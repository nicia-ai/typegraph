// @ts-check

/**
 * The declared-refusal catch ban, as a local rule.
 *
 * A declared refusal (a uniqueness, disjointness, cardinality, composition,
 * durable-identity or acyclicity verdict) that a write raises inside a
 * transaction may follow an effect the write already made. Turning one into
 * a value the caller carries on past is therefore a boundary decision, and
 * its one owner is `rowOutcome` (`src/store/operation-scope.ts`): it returns
 * the failure only when the work left no effect behind, and otherwise judges
 * it by the boundary rule and rethrows. A `catch` that tests a caught error
 * against one of these classes is that decision spelled a second time, and
 * is refused here everywhere but in the files `DECLARED_REFUSAL_CATCH_ALLOWLIST`
 * names (`eslint.config.mjs`), each with the reason it does not convert a
 * refusal after an effect into a value.
 */

/** The refusal classes whose catch is a boundary decision. */
export const DECLARED_REFUSAL_CLASSES = [
  "UniquenessError",
  "DisjointError",
  "CardinalityError",
  "CompositionError",
  "CompositionExistenceError",
  "EdgeMatchIdentityConflictError",
  "EdgeAcyclicityError",
  "IdentityEndpointValidityError",
];

const REFUSAL_NAMES = new Set(DECLARED_REFUSAL_CLASSES);

/** @type {import("eslint").Rule.RuleModule} */
const noDeclaredRefusalCatch = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow testing a caught error against a declared refusal class outside rowOutcome",
    },
    messages: {
      refusalCatch:
        "Catching {{name}} turns a declared refusal into a value. Route the row through rowOutcome (src/store/operation-scope.ts), which refuses to do so after an effect, or name this file in DECLARED_REFUSAL_CATCH_ALLOWLIST with the reason.",
    },
    schema: [],
  },
  create(context) {
    /** @type {import("estree").Node[]} */
    const catchBodies = [];
    return {
      "CatchClause > BlockStatement"(
        /** @type {import("estree").Node} */ node,
      ) {
        catchBodies.push(node);
      },
      "CatchClause > BlockStatement:exit"() {
        catchBodies.pop();
      },
      BinaryExpression(node) {
        if (catchBodies.length === 0) return;
        if (node.operator !== "instanceof") return;
        if (node.right.type !== "Identifier") return;
        if (!REFUSAL_NAMES.has(node.right.name)) return;
        context.report({
          node,
          messageId: "refusalCatch",
          data: { name: node.right.name },
        });
      },
    };
  },
};

/**
 * Files that test a caught error against a declared refusal class, each with
 * the reason it is not a second spelling of `rowOutcome`'s decision.
 */
export const DECLARED_REFUSAL_CATCH_ALLOWLIST = {
  "src/store/claims/node-claims.ts":
    "issuingClaims rethrows the refusal, mapped onto the caller's entries; it never becomes a value",
  "src/graph-merge/merge.ts":
    "the identity commit refusal is translated and rethrown; it never becomes a value",
  "src/store/operations/edge-operations.ts":
    "getOrCreateByEndpoints convergence retries: each attempt's write frame has already judged the failure by the boundary rule, so a retry after an effect inside a caller's transaction is refused as doomed; the bulk retry's own `wrote` guard covers a backend without transactions, where nothing dooms",
  "src/store/operations/node-operations.ts":
    "getOrCreateByConstraint convergence retries: each attempt's write frame has already judged the failure by the boundary rule, so a retry after an effect inside a caller's transaction is refused as doomed; the bulk retry's own `wrote` guard covers a backend without transactions, where nothing dooms",
};

export const declaredRefusalCatchPlugin = {
  rules: {
    "no-declared-refusal-catch": noDeclaredRefusalCatch,
  },
};
