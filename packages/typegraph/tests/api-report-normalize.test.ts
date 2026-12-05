import { describe, expect, it } from "vitest";

import { normalizeZodEnumMemberOrder } from "../scripts/api-report-normalize";

const ENUM_LISTING = `cause: z.ZodEnum<{
    fold: "fold";
    assert: "assert";
    detach: "detach";
    "window-end": "window-end";
}>;`;

function equivalent(left: string, right: string): boolean {
  return (
    normalizeZodEnumMemberOrder(left) === normalizeZodEnumMemberOrder(right)
  );
}

describe("API report ZodEnum member order", () => {
  it("accepts reordered self-mapped members, including quoted keys", () => {
    const reordered = `cause: z.ZodEnum<{
    "window-end": "window-end";
    detach: "detach";
    fold: "fold";
    assert: "assert";
}>;`;
    expect(equivalent(ENUM_LISTING, reordered)).toBe(true);
  });

  it("rejects a dropped member", () => {
    expect(
      equivalent(
        ENUM_LISTING,
        ENUM_LISTING.replace('    detach: "detach";\n', ""),
      ),
    ).toBe(false);
  });

  it("rejects an added member", () => {
    const added = ENUM_LISTING.replace(
      '    detach: "detach";',
      '    detach: "detach";\n    restore: "restore";',
    );
    expect(equivalent(ENUM_LISTING, added)).toBe(false);
  });

  it("rejects a changed member value", () => {
    const changed = ENUM_LISTING.replace(
      'detach: "detach";',
      'detach: "detached";',
    );
    expect(equivalent(ENUM_LISTING, changed)).toBe(false);
  });

  it("rejects reordered ZodObject properties", () => {
    const original = `item: z.ZodObject<{
    fold: "fold";
    detach: "detach";
}>;`;
    const reordered = `item: z.ZodObject<{
    detach: "detach";
    fold: "fold";
}>;`;
    expect(equivalent(original, reordered)).toBe(false);
  });

  it("rejects reordered plain object properties", () => {
    const original = `item: Foo<{
    fold: "fold";
    detach: "detach";
}>;`;
    const reordered = `item: Foo<{
    detach: "detach";
    fold: "fold";
}>;`;
    expect(equivalent(original, reordered)).toBe(false);
  });

  it("normalizes consecutive ZodEnum listings independently", () => {
    const original = `first: z.ZodEnum<{
    fold: "fold";
    detach: "detach";
}>;
second: z.ZodEnum<{
    assert: "assert";
    restore: "restore";
}>;`;
    const reordered = `first: z.ZodEnum<{
    detach: "detach";
    fold: "fold";
}>;
second: z.ZodEnum<{
    restore: "restore";
    assert: "assert";
}>;`;
    const moved = `first: z.ZodEnum<{
    fold: "fold";
}>;
second: z.ZodEnum<{
    assert: "assert";
    restore: "restore";
    detach: "detach";
}>;`;
    expect(equivalent(original, reordered)).toBe(true);
    expect(equivalent(original, moved)).toBe(false);
  });

  it("rejects reordering when a member line has trailing text", () => {
    const original = `cause: z.ZodEnum<{
    fold: "fold"; // note
    detach: "detach";
}>;`;
    const reordered = `cause: z.ZodEnum<{
    detach: "detach";
    fold: "fold"; // note
}>;`;
    expect(equivalent(original, reordered)).toBe(false);
  });

  it("rejects reordered ZodEnum members when one is not self-mapped", () => {
    const original = `cause: z.ZodEnum<{
    fold: "fold";
    detach: "detached";
}>;`;
    const reordered = `cause: z.ZodEnum<{
    detach: "detached";
    fold: "fold";
}>;`;
    expect(equivalent(original, reordered)).toBe(false);
  });
});
