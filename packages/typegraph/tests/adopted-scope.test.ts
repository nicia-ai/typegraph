import { describe, expect, it } from "vitest";

import { ConfigurationError } from "../src/errors";
import { withAdoptedTransactionScope } from "../src/store/evolution";

describe("adopted callback scope", () => {
  it("preserves nested ordinary callback composition", async () => {
    const backend = {};
    const session = {};
    const result = await withAdoptedTransactionScope(
      backend,
      session,
      async () =>
        withAdoptedTransactionScope(backend, session, async () => {
          await Promise.resolve();
          return "nested ordinary";
        }),
    );
    expect(result).toBe("nested ordinary");
  });

  it("refuses evolution inside an ordinary callback", async () => {
    const backend = {};
    const session = {};
    await expect(
      withAdoptedTransactionScope(backend, session, async () =>
        withAdoptedTransactionScope(
          backend,
          session,
          async () => {
            await Promise.resolve();
            return "unreached";
          },
          true,
        ),
      ),
    ).rejects.toThrow(ConfigurationError);
  });

  it("refuses an ordinary callback inside evolution and releases scope on failure", async () => {
    const backend = {};
    const session = {};
    await expect(
      withAdoptedTransactionScope(
        backend,
        session,
        async () => {
          await withAdoptedTransactionScope(backend, session, async () => {
            await Promise.resolve();
            return "unreached";
          });
        },
        true,
      ),
    ).rejects.toThrow(ConfigurationError);
    await expect(
      withAdoptedTransactionScope(backend, session, async () => {
        await Promise.resolve();
        return "released";
      }),
    ).resolves.toBe("released");
  });
});
