/**
 * The connection options both DoltLite factories accept. They live apart from
 * the backend factory so the Store entrypoint can name them without reaching
 * Drizzle, which only its factory may load.
 */
import { type LocalSqliteOpenMode } from "../sqlite/local-options";

/**
 * `"create"` opens the file, creating it when it is missing. `"read-only"`
 * opens an existing, already provisioned file and refuses every write.
 */
export type DoltliteOpenMode = Exclude<LocalSqliteOpenMode, "existing">;

export type DoltliteConnectionOptions = Readonly<{
  /** Database file path. Defaults to an in-memory database. */
  path?: string;
  /** Defaults to `"create"`. */
  openMode?: DoltliteOpenMode;
  /** Existing branch, pinned for this connection's lifetime. */
  branch?: string;
  /** `PRAGMA busy_timeout`, in milliseconds. Defaults to 0. */
  busyTimeoutMs?: number;
  /** Pass `false` to disable the exact vec1 vector scans. */
  vector?: false;
}>;
