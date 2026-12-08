/**
 * Types for the write-boundary lint plugin and its allowlists, so the
 * ratchet test that consumes the SAME module the config does type-checks.
 */
import type { Rule } from "eslint";

export declare const DECLARED_REFUSAL_CLASSES: readonly string[];
export declare const EFFECT_COUNTER_ACCESSORS: readonly string[];
export declare const DECLARED_REFUSAL_CATCH_ALLOWLIST: Readonly<
  Record<string, string>
>;
export declare const DOOM_CALL_ALLOWLIST: Readonly<Record<string, string>>;
export declare const EFFECT_COUNTER_ALLOWLIST: Readonly<Record<string, string>>;
export declare const declaredRefusalCatchPlugin: Readonly<{
  rules: Readonly<Record<string, Rule.RuleModule>>;
}>;
