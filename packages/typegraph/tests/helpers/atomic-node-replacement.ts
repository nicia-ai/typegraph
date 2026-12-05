import { type GraphBackend } from "../../src/backend/types";

/**
 * Whether `bulkReplaceById` inside `store.transaction` on `backend` is first
 * attempted as the fused `replaceNodes` program: the PostgreSQL adapter runs
 * it in a caller's transaction, the SQLite drivers take the portable path
 * there. When the program's claim fence refuses, it answers with no row and
 * no proof that its statements changed nothing, so the Store's refusal that
 * follows comes after an effect and dooms the transaction (contract G2). The
 * portable path refuses before its first write and keeps the transaction.
 */
export function replacesNodesThroughAtomicProgram(
  backend: GraphBackend,
): boolean {
  return backend.dialect === "postgres";
}
