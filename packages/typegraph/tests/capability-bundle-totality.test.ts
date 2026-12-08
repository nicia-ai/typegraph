/**
 * T9 — runtime witness for the pilot capability-bundle registry's totality
 * and disjointness (I5).
 *
 * The compile-time proofs at the bottom of `bundle-registry.ts` guarantee
 * this holds for the TYPE; this suite is the runtime witness over the DATA,
 * so a drift between the type-level names and the actual `as const` values
 * (which the type-level proofs cannot see, since they only see the inferred
 * literal types) fails a test rather than only failing silently at the type
 * level in some future edit.
 */
import { describe, expect, it } from "vitest";

import {
  CAPABILITY_BUNDLES,
  UNBUNDLED_OPTIONAL_MEMBERS,
  WS5B_SEED_BUNDLES,
} from "../src/backend/capabilities/bundle-registry";
import { assertRatchetCount } from "./guards/ratchet-helper";

function bundledMembers(): readonly string[] {
  const members: string[] = [];
  for (const bundle of CAPABILITY_BUNDLES) {
    if ("core" in bundle) members.push(...bundle.core);
    if ("extras" in bundle) {
      for (const extra of bundle.extras) members.push(...extra.members);
    }
  }
  return members;
}

describe("capability bundle totality (T9)", () => {
  it("16 pilot + 94 unbundled = 110, with no member counted twice", () => {
    const bundled = bundledMembers();
    const bundledSet = new Set(bundled);
    expect(bundled.length).toBe(bundledSet.size);

    const unbundledNames = Object.keys(UNBUNDLED_OPTIONAL_MEMBERS);
    const overlap = unbundledNames.filter((name) => bundledSet.has(name));
    expect(overlap).toEqual([]);

    assertRatchetCount("bundle-totality:pilot-members", bundledSet.size);
    assertRatchetCount(
      "bundle-totality:unbundled-members",
      unbundledNames.length,
    );
    assertRatchetCount(
      "bundle-totality:total-optional-members",
      bundledSet.size + unbundledNames.length,
    );
  });

  it("pairwise bundle member sets are disjoint", () => {
    const seen = new Map<string, string>();
    for (const bundle of CAPABILITY_BUNDLES) {
      const members: string[] = [];
      if ("core" in bundle) members.push(...bundle.core);
      if ("extras" in bundle) {
        for (const extra of bundle.extras) members.push(...extra.members);
      }
      for (const member of members) {
        const owner = seen.get(member);
        expect(
          owner,
          `"${member}" claimed by both "${owner}" and "${bundle.id}"`,
        ).toBeUndefined();
        seen.set(member, bundle.id);
      }
    }
  });

  it("every `reasoned` entry carries a non-empty reason", () => {
    for (const [name, entry] of Object.entries(UNBUNDLED_OPTIONAL_MEMBERS)) {
      if (entry.kind !== "reasoned") continue;
      expect(
        entry.reason.length,
        `"${name}" has an empty reason`,
      ).toBeGreaterThan(0);
    }
  });

  it("every `deferred` entry carries a bundle and a ceiling", () => {
    for (const [name, entry] of Object.entries(UNBUNDLED_OPTIONAL_MEMBERS)) {
      if (entry.kind !== "deferred") continue;
      expect(entry.workstream).toBe("WS5b");
      expect(typeof entry.bundle, `"${name}" has no bundle`).toBe("string");
      expect(
        entry.ceiling,
        `"${name}" has a negative ceiling`,
      ).toBeGreaterThanOrEqual(0);
    }
  });

  it("grouping `deferred` entries by bundle reproduces WS5B_SEED_BUNDLES exactly", () => {
    const grouped = new Map<string, Set<string>>();
    for (const [name, entry] of Object.entries(UNBUNDLED_OPTIONAL_MEMBERS)) {
      if (entry.kind !== "deferred") continue;
      const members = grouped.get(entry.bundle) ?? new Set<string>();
      members.add(name);
      grouped.set(entry.bundle, members);
    }

    const seedBundleIds = Object.keys(WS5B_SEED_BUNDLES);
    expect([...grouped.keys()].toSorted()).toEqual(
      [...seedBundleIds].toSorted(),
    );

    for (const [bundleId, members] of grouped) {
      const seedMembers =
        WS5B_SEED_BUNDLES[bundleId as keyof typeof WS5B_SEED_BUNDLES];
      expect([...members].toSorted(), `bundle "${bundleId}"`).toEqual(
        [...seedMembers].toSorted(),
      );
    }
  });

  it("43 reasoned entries sum to 159 accesses; 51 deferred entries sum to 282", () => {
    const entries = Object.values(UNBUNDLED_OPTIONAL_MEMBERS);
    const reasoned = entries.filter((entry) => entry.kind === "reasoned");
    const deferred = entries.filter((entry) => entry.kind === "deferred");
    assertRatchetCount("bundle-totality:reasoned-entries", reasoned.length);
    assertRatchetCount("bundle-totality:deferred-entries", deferred.length);
    assertRatchetCount(
      "bundle-totality:reasoned-accesses",
      reasoned.reduce((sum, entry) => sum + entry.accesses, 0),
    );
    assertRatchetCount(
      "bundle-totality:deferred-ceilings",
      deferred.reduce((sum, entry) => sum + entry.ceiling, 0),
    );
  });
});
