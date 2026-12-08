/**
 * The statement facade's key is a string literal: the write-pipeline and
 * bundle-member scanners read it to see which backend member a `dispatch`
 * runs. `STATEMENT_KEY_RESTRICTIONS` (spread into every `src` block through
 * `SOURCE_WIDE_RESTRICTIONS`) refuses a computed key; this fires the
 * selectors through ESLint's own rule tester.
 */
import { RuleTester } from "eslint";
import { builtinRules } from "eslint/use-at-your-own-risk";
import { describe, it } from "vitest";

import { STATEMENT_KEY_RESTRICTIONS } from "../eslint.config.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

// The rule under test is ESLint's own; `builtinRules` is the only export
// that hands a core rule to RuleTester.
// eslint-disable-next-line @typescript-eslint/no-deprecated -- see above
const noRestrictedSyntax = builtinRules.get("no-restricted-syntax");
if (noRestrictedSyntax === undefined) {
  throw new Error("ESLint no longer ships no-restricted-syntax.");
}

const options = [...STATEMENT_KEY_RESTRICTIONS];
const [literalKeyRestriction] = STATEMENT_KEY_RESTRICTIONS;
if (literalKeyRestriction === undefined) {
  throw new Error("STATEMENT_KEY_RESTRICTIONS is empty.");
}

new RuleTester({
  languageOptions: { ecmaVersion: "latest", sourceType: "module" },
}).run("statement facade keys are string literals", noRestrictedSyntax, {
  valid: [
    {
      code: 'dispatch(source, "insertNode", params);',
      options,
    },
    {
      code: 'resolveNodeSetUpdateMember(source, "updateNodeSet");',
      options,
    },
  ],
  invalid: [
    {
      code: "dispatch(source, key, params);",
      options,
      errors: [{ message: literalKeyRestriction.message }],
    },
    {
      code: "resolveNodeSetUpdateMember(source, key);",
      options,
      errors: [{ message: literalKeyRestriction.message }],
    },
  ],
});
