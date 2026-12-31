/**
 * The two postgres-js majors TypeGraph supports, for the suites whose subject
 * is what the driver itself does with a transaction. The full lane runs on
 * the newest one; `postgres-js-3` is an alias of the previous major.
 */
import postgres4 from "postgres";
import postgres3 from "postgres-js-3";

export type PostgresJsVersion = Readonly<{
  name: "postgres-js 3" | "postgres-js 4";
  /**
   * Both majors take the arguments these suites pass and return a client
   * Drizzle drives the same way; the newest major's types stand for both.
   */
  connect: typeof postgres4;
  /**
   * Whether `begin()` rejects when the server answers its `COMMIT` with
   * `ROLLBACK`. Version 3 resolves.
   */
  reportsServerRollback: boolean;
  /** Whether a `max` from the URL or `PGMAX` is turned into a number. */
  coercesMax: boolean;
}>;

const POSTGRES_JS_3: PostgresJsVersion = {
  name: "postgres-js 3",
  connect: postgres3 as unknown as typeof postgres4,
  reportsServerRollback: false,
  coercesMax: false,
};

export const POSTGRES_JS_4: PostgresJsVersion = {
  name: "postgres-js 4",
  connect: postgres4,
  reportsServerRollback: true,
  coercesMax: true,
};

export const POSTGRES_JS_VERSIONS: readonly PostgresJsVersion[] = [
  POSTGRES_JS_3,
  POSTGRES_JS_4,
];
