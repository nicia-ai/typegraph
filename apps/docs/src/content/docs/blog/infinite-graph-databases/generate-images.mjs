#!/usr/bin/env node
// PATTERN: field to the horizon (see .claude/skills/blog-cover/SKILL.md).
//
// Every tenant's graph is a tile on a plane that runs to the horizon, seen in
// true perspective. One is awake; the rest exist only as names.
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

const SLUG = "infinite-graph-databases";

const NODE_RADIUS = 0.17;
const EDGE_HALF_WIDTH = 0.03;
/** Node centres inside a one-unit tile; `v` runs away from the viewer. */
const NODES = [
  { u: 0.5, v: 0.76 },
  { u: 0.79, v: 0.24 },
  { u: 0.21, v: 0.24 },
];

/**
 * @typedef {Readonly<{ centerX: number; horizonY: number; tileWidth: number; cameraHeight: number }>} Camera
 */

/**
 * @param {Camera} camera
 * @param {number} across
 * @param {number} depth
 * @returns {string}
 */
function project(
  { centerX, horizonY, tileWidth, cameraHeight },
  across,
  depth,
) {
  const x = centerX + (across * tileWidth) / depth;
  const y = horizonY + (cameraHeight * tileWidth) / depth;
  return `${x.toFixed(1)} ${y.toFixed(2)}`;
}

/**
 * One graph lying flat on the plane, as SVG path data.
 * @param {Camera} camera
 * @param {number} column
 * @param {number} depth
 * @returns {string}
 */
function graphPath(camera, column, depth) {
  const circles = NODES.map(({ u, v }) => {
    const across = column - 0.5 + u;
    const near = depth + v - NODE_RADIUS;
    const far = depth + v + NODE_RADIUS;
    const scale = camera.tileWidth * camera.cameraHeight;
    const radiusX = (NODE_RADIUS * camera.tileWidth) / (depth + v);
    const radiusY = (scale / near - scale / far) / 2;
    const middle = 2 / (1 / near + 1 / far);
    const x = camera.centerX + (across * camera.tileWidth) / (depth + v);
    const y = camera.horizonY + scale / middle;
    return `M${(x - radiusX).toFixed(1)} ${y.toFixed(2)}a${radiusX.toFixed(2)} ${radiusY.toFixed(2)} 0 1 1 ${(2 * radiusX).toFixed(2)} 0a${radiusX.toFixed(2)} ${radiusY.toFixed(2)} 0 1 1 ${(-2 * radiusX).toFixed(2)} 0z`;
  }).join("");
  const edges = NODES.map((from, index) => {
    const to = NODES[(index + 1) % NODES.length] ?? from;
    const length = Math.hypot(to.u - from.u, to.v - from.v);
    const offsetU = (-(to.v - from.v) / length) * EDGE_HALF_WIDTH;
    const offsetV = ((to.u - from.u) / length) * EDGE_HALF_WIDTH;
    const corners = [
      [from.u + offsetU, from.v + offsetV],
      [to.u + offsetU, to.v + offsetV],
      [to.u - offsetU, to.v - offsetV],
      [from.u - offsetU, from.v - offsetV],
    ].map(([u = 0, v = 0]) => project(camera, column - 0.5 + u, depth + v));
    return `M${corners.join("L")}z`;
  }).join("");
  return circles + edges;
}

/**
 * @param {{ camera: Camera; nearest: number; rows: number; awake: Readonly<{ row: number; column: number }> }} options
 * @returns {string}
 */
function renderField({ camera, nearest, rows, awake }) {
  return Array.from({ length: rows }, (_, row) => {
    const depth = nearest + row;
    // The far edge of a row spans the most tiles, so it sets the reach.
    const reach = Math.ceil(
      (CANVAS_WIDTH * (depth + 1)) / (2 * camera.tileWidth),
    );
    const columns = Array.from(
      { length: 2 * reach + 1 },
      (_unused, index) => index - reach,
    );
    const asleep = columns
      .filter((column) => row !== awake.row || column !== awake.column)
      .map((column) => graphPath(camera, column, depth));
    const lit =
      row === awake.row ?
        `<path d="${graphPath(camera, awake.column, depth)}" fill="${PAPER}"/>`
      : "";
    return `<path d="${asleep.join("")}" fill="${INK}"/>${lit}`;
  }).join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.engines,
    body: renderField({
      camera: {
        centerX: 600,
        horizonY: 56,
        tileWidth: 800,
        cameraHeight: 1.85,
      },
      nearest: 2.35,
      rows: 110,
      awake: { row: 2, column: 1 },
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.engines,
    body: `${renderPrintTitle({ lines: ["An Infinite Supply", "of Graph Databases"], x: 56, y: 118, size: 98 })}
  ${renderPrintMark({ x: 1000, y: 38 })}
  ${renderField({
    camera: {
      centerX: 600,
      horizonY: 262,
      tileWidth: 800,
      cameraHeight: 1.3,
    },
    nearest: 2.7,
    rows: 110,
    awake: { row: 2, column: 1 },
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
