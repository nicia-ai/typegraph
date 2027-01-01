// Zero-dependency Cloudflare R2 + Workers Cache API snapshot persistence adapter
// for `.tgcsr` v2 ("TGCSR002") binary snapshots.

import type { GraphDef } from "@nicia-ai/typegraph";

import type { BloodCsrAccelerator } from "./accelerator";

const DEFAULT_CACHE_TTL_SECONDS = 300;
const SNAPSHOT_CONTENT_TYPE = "application/octet-stream";

/** Minimal structural subset of Cloudflare Workers `R2ObjectBody`. */
export type R2SnapshotObjectBody = Readonly<{
  arrayBuffer: () => Promise<ArrayBuffer>;
}>;

/** Minimal structural subset of Cloudflare Workers `R2Bucket`. */
export type R2SnapshotBucket = Readonly<{
  get: (key: string) => Promise<R2SnapshotObjectBody | null | undefined>;
  put: (
    key: string,
    value: ArrayBuffer | ArrayBufferView | Uint8Array,
    options?: Readonly<{
      httpMetadata?: Readonly<{ contentType?: string }>;
    }>,
  ) => Promise<unknown>;
}>;

/** Minimal structural subset of Cloudflare Workers `Cache` (`caches.default`). */
export type WorkersCacheLike = Readonly<{
  match: (request: Request | string) => Promise<Response | undefined>;
  put: (request: Request | string, response: Response) => Promise<void>;
  delete?: (request: Request | string) => Promise<boolean>;
}>;

export type SaveSnapshotToR2Options = Readonly<{
  bucket: R2SnapshotBucket;
  key: string;
  /** Optional Workers Cache API (`caches.default`) to warm or invalidate. */
  cache?: WorkersCacheLike | undefined;
  /** Synthetic HTTPS URL used as the Workers Cache API key (defaults to `https://tgcsr.internal/<key>`). */
  cacheUrl?: string | undefined;
  /** `Cache-Control: max-age=...` TTL in seconds when warming the PoP cache (default: 300). */
  cacheTtlSeconds?: number | undefined;
}>;

export type LoadSnapshotFromCacheOrR2Options = Readonly<{
  bucket: R2SnapshotBucket;
  key: string;
  /** Optional Workers Cache API (`caches.default`) checked before hitting R2. */
  cache?: WorkersCacheLike | undefined;
  /** Synthetic HTTPS URL used as the Workers Cache API key (defaults to `https://tgcsr.internal/<key>`). */
  cacheUrl?: string | undefined;
  /** `Cache-Control: max-age=...` TTL in seconds when populating the PoP cache on R2 miss (default: 300). */
  cacheTtlSeconds?: number | undefined;
}>;

export type LoadSnapshotFromCacheOrR2Result = Readonly<{
  loaded: boolean;
  source: "cache" | "r2" | "miss";
  byteLength: number;
}>;

function resolveCacheKeyUrl(key: string, cacheUrl?: string): string {
  if (cacheUrl !== undefined) return cacheUrl;
  const encoded = key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `https://tgcsr.internal/${encoded}`;
}

/**
 * Exports a self-contained `.tgcsr` v2 (`"TGCSR002"`) binary snapshot from
 * `accelerator`, writes it to Cloudflare R2, and optionally warms the local
 * Workers PoP Cache API entry.
 */
export async function saveSnapshotToR2AndCache<G extends GraphDef>(
  accelerator: Pick<BloodCsrAccelerator<G>, "exportSnapshot">,
  options: SaveSnapshotToR2Options,
): Promise<Readonly<{ key: string; byteLength: number }>> {
  const bytes = accelerator.exportSnapshot();
  await options.bucket.put(options.key, bytes, {
    httpMetadata: { contentType: SNAPSHOT_CONTENT_TYPE },
  });

  if (options.cache !== undefined) {
    const ttl = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
    const cacheRequest = new Request(
      resolveCacheKeyUrl(options.key, options.cacheUrl),
      { method: "GET" },
    );
    const body = new Uint8Array(bytes.byteLength);
    body.set(bytes);
    await options.cache.put(
      cacheRequest,
      new Response(body, {
        headers: {
          "content-type": SNAPSHOT_CONTENT_TYPE,
          "cache-control": `public, max-age=${ttl}`,
        },
      }),
    );
  }

  return { key: options.key, byteLength: bytes.byteLength };
}

/**
 * Cold-loads a `.tgcsr` v2 (`"TGCSR002"`) snapshot from the local Cloudflare
 * Workers PoP Cache API when warm, falling back to R2 (and populating the PoP
 * cache) on a cache miss. Returns `{ loaded: false, source: "miss", byteLength: 0 }`
 * when no snapshot exists yet so the caller can fall back to SQL hydration.
 */
export async function loadSnapshotFromCacheOrR2<G extends GraphDef>(
  accelerator: Pick<BloodCsrAccelerator<G>, "loadSnapshot">,
  options: LoadSnapshotFromCacheOrR2Options,
): Promise<LoadSnapshotFromCacheOrR2Result> {
  const cacheRequest =
    options.cache === undefined ?
      undefined
    : new Request(resolveCacheKeyUrl(options.key, options.cacheUrl), {
        method: "GET",
      });

  if (options.cache !== undefined && cacheRequest !== undefined) {
    const cached = await options.cache.match(cacheRequest);
    if (cached !== undefined) {
      const bytes = new Uint8Array(await cached.arrayBuffer());
      await accelerator.loadSnapshot(bytes);
      return { loaded: true, source: "cache", byteLength: bytes.byteLength };
    }
  }

  const object = await options.bucket.get(options.key);
  if (object === null || object === undefined) {
    return { loaded: false, source: "miss", byteLength: 0 };
  }

  const arrayBuffer = await object.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  if (options.cache !== undefined && cacheRequest !== undefined) {
    const ttl = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await options.cache.put(
      cacheRequest,
      new Response(copy, {
        headers: {
          "content-type": SNAPSHOT_CONTENT_TYPE,
          "cache-control": `public, max-age=${ttl}`,
        },
      }),
    );
  }

  await accelerator.loadSnapshot(bytes);
  return { loaded: true, source: "r2", byteLength: bytes.byteLength };
}
