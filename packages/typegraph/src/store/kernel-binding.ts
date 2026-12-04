/**
 * The Store's kernel: the one `createKernel()` this module copy builds
 * (production has one kernel; the kernel's own tests build theirs). The only
 * Store module that imports a value from `src/backend/kernel`.
 */
import {
  type ChargeSink,
  createKernel,
  type GenerationStatements,
  type Kernel,
} from "../backend/kernel";
import { CompilerInvariantError } from "../errors";

export const STORE_KERNEL: Kernel = createKernel();

/**
 * Receipt attribution for one root call: `onEffect` runs once per settled
 * effect-bearing statement.
 */
export function rootCallCharge(onEffect: () => void): ChargeSink {
  return {
    effect: () => {
      onEffect();
    },
  };
}

function unroutedGenerationStatement(
  member: keyof GenerationStatements,
): () => never {
  return () => {
    throw new CompilerInvariantError(
      "The kernel issued a generation statement the Store does not route through it yet.",
      { member },
    );
  };
}

/**
 * The statements of a generation whose control statements the Store does not
 * route through the kernel yet: every member refuses, so a kernel call that
 * would issue one fails loudly instead of issuing nothing.
 */
export const UNROUTED_GENERATION_STATEMENTS: GenerationStatements = {
  savepoint: unroutedGenerationStatement("savepoint"),
  release: unroutedGenerationStatement("release"),
  rollbackTo: unroutedGenerationStatement("rollbackTo"),
  commit: unroutedGenerationStatement("commit"),
  rollback: unroutedGenerationStatement("rollback"),
  classifyFailure: unroutedGenerationStatement("classifyFailure"),
};
