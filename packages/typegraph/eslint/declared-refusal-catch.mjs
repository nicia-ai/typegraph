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
 * A rule refusing a call of any of `names` outside the allowlisted files,
 * which `eslint.config.mjs` lifts it for.
 *
 * @param {string} description
 * @param {string} message
 * @param {ReadonlySet<string>} names
 * @returns {import("eslint").Rule.RuleModule}
 */
function unlistedCallRule(description, message, names) {
  return {
    meta: {
      type: "problem",
      docs: { description },
      messages: { unlistedCall: message },
      schema: [],
    },
    create(context) {
      return {
        CallExpression(node) {
          if (
            node.callee.type === "Identifier" &&
            names.has(node.callee.name)
          ) {
            context.report({ node, messageId: "unlistedCall" });
          }
        },
      };
    },
  };
}

/**
 * A call of `doomNativeTransaction` outside the files
 * `DOOM_CALL_ALLOWLIST` names: a doom the boundary rule did not decide.
 */
const noUnlistedDoom = unlistedCallRule(
  "Disallow dooming a native transaction outside the boundary rule's owner and the allowlisted sites",
  "A failure dooms its transaction through the boundary rule (failAtBoundary, src/store/operation-scope.ts). Route it there, or name this file in DOOM_CALL_ALLOWLIST with the reason it dooms on its own.",
  new Set(["doomNativeTransaction"]),
);

/** The accessors of a root call's effect counter (`operation-scope.ts`). */
export const EFFECT_COUNTER_ACCESSORS = [
  "operationEffectMarks",
  "operationMarksCheckpoint",
  "observeOperationEffectMarks",
];

/**
 * A call of an effect-counter accessor outside the files
 * `EFFECT_COUNTER_ALLOWLIST` names: a second reader of the evidence the
 * boundary rule decides from.
 */
const noUnlistedEffectCounter = unlistedCallRule(
  "Disallow reading or restoring a root call's effect counter outside the allowlisted sites",
  "The root call's effect counter is the boundary rule's evidence (failAtBoundary, src/store/operation-scope.ts). Do not read or restore it here, or name this file in EFFECT_COUNTER_ALLOWLIST with the reason.",
  new Set(EFFECT_COUNTER_ACCESSORS),
);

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

/**
 * Files that doom a native transaction themselves, each with the reason the
 * boundary rule cannot decide it.
 */
export const DOOM_CALL_ALLOWLIST = {
  "src/store/operation-scope.ts":
    "the boundary rule's owner (failAtBoundary), and settleCall's doom of an admitted call that fails after its callback settled",
  "src/store/native-transaction-state.ts": "defines doomNativeTransaction",
  "src/store/operations/node-row-locks.ts":
    "losing the lock order ends the transaction: the one exception to the boundary rule, whatever the effects",
  "src/store/recorded-capture.ts":
    "a capture savepoint whose ROLLBACK TO failed (SavepointRecoveryFailure), and a capture left unflushed, cannot be restored by any unit",
  "src/store/store.ts":
    "an adopted transaction's callback threw: the store does not own the commit, so it dooms the session it was handed",
  "src/backend/drizzle/postgres.ts":
    "the engine's own savepoint recovery and atomic batch observe a failed ROLLBACK TO or a statement the engine aborted below any TypeGraph unit",
};

/**
 * Files that read or restore a root call's effect counter, each with the
 * reason the boundary rule's owner cannot do it for them.
 */
export const EFFECT_COUNTER_ALLOWLIST = {
  "src/store/operation-scope.ts":
    "owns the counter: the gateway advances it, failAtBoundary and settleCall decide from it, and these accessors are defined here",
  "src/store/operations/write-transaction.ts":
    "runWriteFrame snapshots the counter before the frame's work, the `since` it hands failAtBoundary",
  "src/store/recorded-capture.ts":
    "a capture savepoint registers a checkpoint so its rollback rewinds the counter: what the rollback undid is no longer an effect of the call",
};

export const declaredRefusalCatchPlugin = {
  rules: {
    "no-declared-refusal-catch": noDeclaredRefusalCatch,
    "no-unlisted-doom": noUnlistedDoom,
    "no-unlisted-effect-counter": noUnlistedEffectCounter,
  },
};
