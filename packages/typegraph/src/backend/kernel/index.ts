/**
 * The write-path kernel (`./api.ts` is its frozen API): call and unit
 * admission per `specs/TransactionSession.tla`, dispatch with one override
 * stack over every dispatchable key, capability attenuation, epoch-path
 * evidence, and the query bracket. Store code reaches it through the facades
 * (`src/backend/statements.ts`, `src/store/statements.ts`).
 */
export type * from "./api";
export { createKernel } from "./kernel";
export { DEFAULT_KERNEL_PREDICATES, pathCurrency } from "./predicates";
export { kernelRefusalOf } from "./refusals";
