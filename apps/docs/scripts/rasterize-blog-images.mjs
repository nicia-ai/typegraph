#!/usr/bin/env node
// Runs a post's generate-images.mjs and writes cover.png and social.png next
// to it, using a locally installed Chrome (override with CHROME_PATH).
//
// Usage:
//   node scripts/rasterize-blog-images.mjs <slug> [<slug> ...]

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CANVAS_HEIGHT, CANVAS_WIDTH } from "./lib/blog-art.mjs";

const BLOG_DIR = fileURLToPath(
  new URL("../src/content/docs/blog", import.meta.url),
);
const CHROME_PATH =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const IMAGE_NAMES = /** @type {const} */ (["cover", "social"]);

/**
 * Chrome stalls when navigated straight to an SVG file, so each SVG is
 * wrapped in a bare page first.
 * @param {string} slug
 * @returns {void}
 */
function rasterizePost(slug) {
  const postDir = path.join(BLOG_DIR, slug);
  const workDir = mkdtempSync(path.join(tmpdir(), "blog-images-"));
  try {
    execFileSync(process.execPath, [
      path.join(postDir, "generate-images.mjs"),
      "--out-dir",
      workDir,
    ]);
    for (const name of IMAGE_NAMES) {
      const svg = readFileSync(
        path.join(workDir, `${slug}-${name}.svg`),
        "utf8",
      );
      const page = path.join(workDir, `${name}.html`);
      writeFileSync(
        page,
        `<!doctype html><meta charset="utf-8"><style>body{margin:0}svg{display:block}</style>${svg}`,
      );
      execFileSync(
        CHROME_PATH,
        [
          "--headless",
          "--hide-scrollbars",
          "--force-device-scale-factor=1",
          "--virtual-time-budget=1500",
          `--user-data-dir=${path.join(workDir, "profile")}`,
          `--window-size=${CANVAS_WIDTH},${CANVAS_HEIGHT}`,
          `--screenshot=${path.join(postDir, `${name}.png`)}`,
          pathToFileURL(page).href,
        ],
        { stdio: "pipe" },
      );
    }
    process.stdout.write(`Rendered ${slug}\n`);
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  }
}

const slugs = process.argv.slice(2);
if (slugs.length === 0) {
  process.stderr.write(
    "Usage: rasterize-blog-images.mjs <slug> [<slug> ...]\n",
  );
  process.exitCode = 1;
}
for (const slug of slugs) rasterizePost(slug);
