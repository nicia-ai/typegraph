import type {
  RepeatableApproximateSearch,
  VectorCapabilities,
} from "../../backend/types";
import { UnsupportedBackendCapabilityError } from "../../errors";
import { resolveRepeatableApproximateSearch } from "../dialect/vector-strategy";

/**
 * Whether a compiled query is read a cursor page at a time (`paged`: the
 * `paginate()`, `page()` and `stream()` terminals, and a `batchOnce()` page
 * that carries a cursor) or in one read (`unpaged`). Each page re-runs the
 * whole query, nested statements included, so a paged query compiles every
 * search it holds under the cursor page's checks: an approximate vector
 * search is refused unless `repeatableApproximateSearch`, what the backend
 * running the page declares ({@link pagedStatement}), says it repeats. It is
 * a property of the query, not of one statement's shape: a page of a query
 * without an outer search compiles in the `rows` shape.
 */
export type StatementPaging =
  | Readonly<{ kind: "unpaged" }>
  | Readonly<{
      kind: "paged";
      repeatableApproximateSearch: RepeatableApproximateSearch;
      observeSearch?: (search: PagedSearchRequirement) => void;
    }>;

/** The paging of a query read in one read, every statement's default. */
export const UNPAGED_STATEMENT: StatementPaging = { kind: "unpaged" };

/**
 * The paging of a cursor page read from a backend whose effective vector
 * capabilities are `vector` (`backend.capabilities.vector`, the declaration
 * a caller reads, which a backend may set over its strategy's): the one
 * source of the repeatability the page's approximate searches are checked
 * against, read once per page and shared by every statement nested in it. A
 * backend that declares no vector capabilities declares no repeatable
 * approximate search.
 */
export function pagedStatement(
  vector: VectorCapabilities | undefined,
  observeSearch?: (search: PagedSearchRequirement) => void,
): StatementPaging {
  return {
    kind: "paged",
    repeatableApproximateSearch:
      vector === undefined ?
        {
          repeatable: false,
          reason: "the backend declares no vector capabilities",
        }
      : resolveRepeatableApproximateSearch(vector),
    ...(observeSearch === undefined ? {} : { observeSearch }),
  };
}

/** An emitted approximate vector search, anywhere in the statement. */
type ApproximateSearchSite = Readonly<{
  engine: string;
  nodeKind: string;
  fieldPath: string;
}>;

/** The search permissions actually used by a compiled cursor page. */
export type PagedSearchRequirement =
  | Readonly<{ kind: "approximate-vector"; site: ApproximateSearchSite }>
  | Readonly<{ kind: "fulltext" }>;

export function observePagedSearch(
  paging: StatementPaging,
  search: PagedSearchRequirement,
): void {
  if (paging.kind === "paged") paging.observeSearch?.(search);
}

/** Shared by source compilation and the destination permission check. */
export function assertFulltextSearchAvailable(
  supportsFulltext: boolean,
  dialect: string,
): void {
  if (supportsFulltext) return;
  throw new UnsupportedBackendCapabilityError(
    "$fulltext.matches()",
    "fulltext",
    { dialect, reason: "fulltext_unsupported" },
    "This backend declares no fulltext capability: it was created with `fulltext: false`, or it omits `capabilities.fulltext`.",
  );
}

/** Checks the effective backend declaration for an actual approximate branch. */
export function assertRepeatableApproximateSearch(
  paging: StatementPaging,
  site: ApproximateSearchSite,
): void {
  if (paging.kind !== "paged") return;
  const repeatability = paging.repeatableApproximateSearch;
  if (repeatability.repeatable) {
    observePagedSearch(paging, {
      kind: "approximate-vector",
      site: Object.freeze(site),
    });
    return;
  }
  throw new UnsupportedBackendCapabilityError(
    "Cursor pagination of an approximate vector search",
    "vector.repeatableApproximateSearch",
    { ...site, reason: repeatability.reason },
    `Drop approximate: true to page the exact search, or read the approximate search with execute() alone: ${repeatability.reason}.`,
  );
}
