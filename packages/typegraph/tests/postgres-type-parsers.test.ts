import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { timestampTextParsers } from "../src/backend/drizzle/execution/postgres-type-parsers";
import { requireDefined } from "../src/utils/presence";

const TIMESTAMPTZ_OID = 1184;
const INT8_OID = 20;
const UTC_TEXT = "2026-12-30 09:51:00.12+00";
const CANONICAL_TEXT = "2026-12-30T09:51:00.120Z";

/** A client whose parsers tag what they were given. */
function taggingClient(tag: string) {
  return {
    getTypeParser:
      (oid: number, format = "text") =>
      (value: string) =>
        `${tag}:${oid}:${format}:${value}`,
  };
}

/** The part of a pg Pool, which is an EventEmitter, that is used here. */
function poolOf(): EventEmitter & { connect: () => void } {
  // eslint-disable-next-line unicorn/prefer-event-target
  return Object.assign(new EventEmitter(), {
    connect() {
      return;
    },
  });
}

describe("timestampTextParsers", () => {
  it("converts UTC timestamps itself and leaves the rest to the client", () => {
    const types = requireDefined(
      timestampTextParsers(taggingClient("own"))?.(),
    );
    const timestamp = types.getTypeParser(TIMESTAMPTZ_OID, "text");
    expect(timestamp(UTC_TEXT)).toBe(CANONICAL_TEXT);
    expect(timestamp("2026-12-30 09:51:00.12+01")).toBe(
      "own:1184:text:2026-12-30 09:51:00.12+01",
    );
    expect(types.getTypeParser(TIMESTAMPTZ_OID, "binary")("raw")).toBe(
      "own:1184:binary:raw",
    );
    expect(types.getTypeParser(INT8_OID)("7")).toBe("own:20:text:7");
  });

  it("asks the client for its parser at each query, so a later one counts", () => {
    const parsers = new Map([[INT8_OID, String as (value: string) => unknown]]);
    const client = {
      getTypeParser: (oid: number) => requireDefined(parsers.get(oid)),
    };
    const types = requireDefined(timestampTextParsers(client)?.());
    parsers.set(INT8_OID, Number);
    expect(types.getTypeParser(INT8_OID)("7")).toBe(7);
  });

  it("learns a pool's parsers from the first client it lends out", () => {
    const pool = poolOf();
    const readTypes = requireDefined(timestampTextParsers(pool));
    expect(timestampTextParsers(pool)).toBe(readTypes);
    expect(readTypes()).toBeUndefined();
    expect(pool.listenerCount("acquire")).toBe(1);

    pool.emit("acquire", taggingClient("pooled"));

    const types = requireDefined(readTypes());
    expect(types.getTypeParser(INT8_OID)("7")).toBe("pooled:20:text:7");
    expect(types.getTypeParser(TIMESTAMPTZ_OID)(UTC_TEXT)).toBe(CANONICAL_TEXT);
    expect(pool.listenerCount("acquire")).toBe(0);
  });

  it("offers nothing for a client without type parsers", () => {
    expect(timestampTextParsers({ query: String })).toBeUndefined();
    const pool = poolOf();
    const readTypes = timestampTextParsers(pool);
    pool.emit("acquire", {});
    expect(readTypes?.()).toBeUndefined();
  });
});
