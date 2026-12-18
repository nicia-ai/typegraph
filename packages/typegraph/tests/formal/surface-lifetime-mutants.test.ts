/**
 * The surface reuse design's oracles fail on its mutants. Each mutant of the
 * design (specs/SurfaceLifetime.tla) is applied to the one function that
 * builds a transaction's view, `buildRecordedWriteView`, through a module
 * mock: never on disk, and nothing else of the source changes. Each oracle
 * from surface-reuse-oracles.ts, the same ones
 * surface-lifetime-conformance.test.ts asserts pass, must report a departure
 * on its mutant. A control run with no mutant must report none, so the
 * departures come from the mutant and not from this harness.
 *
 * - `surface-state-slot`: every view's state is one shared slot that each
 *   new transaction overwrites, so a view acts with whichever transaction
 *   opened last. The interleaving oracle must see a transaction's statements
 *   leave its connection (or the run fail outright).
 * - `view-leaks-surface`: the overlay a transaction is handed exposes its
 *   surface through a getter. The reachability oracle must find it.
 */
import { Client, Pool } from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { generatePostgresMigrationSQL } from "../../src/backend/drizzle/ddl";
import type * as WriteTouch from "../../src/store/recorded-capture/write-touch";
import { provisionPostgresTestDatabase } from "../postgres-test-database";
import {
  interleavingDepartures,
  reachabilityFromLiveTransactions,
  runInterleavedTransactions,
} from "./surface-reuse-oracles";

type Mutant = "none" | "surface-state-slot" | "view-leaks-surface";

const applied = vi.hoisted((): { mutant: Mutant } => ({ mutant: "none" }));

vi.mock(
  "../../src/store/recorded-capture/write-touch",
  async (importOriginal) => {
    const original = await importOriginal<typeof WriteTouch>();
    /** The one state slot `surface-state-slot` makes every view share. */
    const sharedState: Partial<Record<string, unknown>> = {};
    return {
      ...original,
      buildRecordedWriteView(
        ...[surface, state]: Parameters<typeof original.buildRecordedWriteView>
      ) {
        switch (applied.mutant) {
          case "surface-state-slot": {
            Object.assign(sharedState, state);
            return original.buildRecordedWriteView(
              surface,
              sharedState as typeof state,
            );
          }
          case "view-leaks-surface": {
            const overlay = original.buildRecordedWriteView(surface, state);
            Object.defineProperty(overlay, "leakedSurface", {
              get: () => surface,
            });
            return overlay;
          }
          case "none": {
            return original.buildRecordedWriteView(surface, state);
          }
        }
      },
    };
  },
);

function withMutant<T>(mutant: Mutant, run: () => Promise<T>): Promise<T> {
  applied.mutant = mutant;
  return run().finally(() => {
    applied.mutant = "none";
  });
}

describe("SurfaceLifetime mutants (reachability)", () => {
  it("finds no surface without a mutant", async () => {
    const { fromBackend, fromStore } = await withMutant("none", () =>
      reachabilityFromLiveTransactions(),
    );
    expect([...fromBackend.leaks, ...fromStore.leaks]).toEqual([]);
  });

  it("finds the surface a view-leaks-surface overlay exposes", async () => {
    const { fromBackend } = await withMutant("view-leaks-surface", () =>
      reachabilityFromLiveTransactions(),
    );
    expect(fromBackend.leaks).toContain("overlay.leakedSurface");
  });
});

const POSTGRES_URL = await provisionPostgresTestDatabase(import.meta.url);

/**
 * Ends every server connection a run's pool opened. A mutant can leave a
 * pooled client checked out forever (it sends on connections it does not
 * own), so the pool cannot be drained: its connections are terminated on
 * the server, which closes every socket, and the pool is left to end.
 */
async function terminateRun(applicationName: string): Promise<void> {
  const admin = new Client({ connectionString: POSTGRES_URL });
  await admin.connect();
  try {
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1",
      [applicationName],
    );
  } finally {
    await admin.end();
  }
}

/** A lock wait ends the run instead of hanging it: a mutant can deadlock. */
const LOCK_TIMEOUT_MS = 5000;
const MUTANT_TIMEOUT_MS = 120_000;

/** The interleaving oracle's departures, or why the run did not finish. */
async function departuresUnder(
  mutant: Mutant,
  prefix: string,
): Promise<readonly string[]> {
  const pool = new Pool({
    connectionString: POSTGRES_URL,
    max: 4,
    application_name: prefix,
    options: `-c lock_timeout=${LOCK_TIMEOUT_MS}`,
  });
  // A terminated connection reports an error on its client; the run is
  // over by then, and nothing reads it.
  pool.on("error", () => {
    /* the run is over; nothing reads a terminated connection's error */
  });
  pool.on("connect", (client) => {
    client.on("error", () => {
      /* a checked-out client a mutant never released reports it here */
    });
  });
  try {
    const run = await withMutant(mutant, () =>
      runInterleavedTransactions(pool, prefix),
    );
    return interleavingDepartures(run);
  } catch (error) {
    return [`the run failed: ${String(error)}`];
  } finally {
    await terminateRun(prefix);
    void pool.end().catch(() => {
      /* a pool a mutant left undrainable never ends cleanly */
    });
  }
}

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "SurfaceLifetime mutants (server PostgreSQL interleaving)",
  () => {
    beforeAll(async () => {
      const setup = new Client({ connectionString: POSTGRES_URL });
      await setup.connect();
      try {
        await setup.query(generatePostgresMigrationSQL());
      } finally {
        await setup.end();
      }
    });

    it(
      "sees nothing depart without a mutant",
      async () => {
        expect(await departuresUnder("none", "mutant-control")).toEqual([]);
      },
      MUTANT_TIMEOUT_MS,
    );

    it(
      "sees a surface-state-slot view act outside its own transaction",
      async () => {
        expect(
          await departuresUnder("surface-state-slot", "mutant-slot"),
        ).not.toEqual([]);
      },
      MUTANT_TIMEOUT_MS,
    );
  },
);
