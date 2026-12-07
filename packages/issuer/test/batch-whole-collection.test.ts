import { describe, expect, it } from "vitest";
import { IssuerError, memoryStores } from "@erc8426/issuer";

import { buildHarness, issuePassTo, newSigner } from "./helpers.js";

/// `BatchPassUpdate(0, type(uint256).max)`: the whole collection in one
///  signal, which is what a contract would emit to say "everything about
///  every pass may have changed" (a collection-wide refresh, or a change of
///  the pass base URI if a contract chooses to signal that). The issuer must
///  take it without walking 2^256 ids and without touching a token it never
///  issued a pass for.
const MAX = (1n << 256n) - 1n;

describe("a BatchPassUpdate over the whole id space", () => {
  it("is served from the store index: only issued passes are read, rendered and pushed", async () => {
    const h = buildHarness({ updateRate: false });
    for (const id of ["1", "7", "9000000000000000000000"]) await issuePassTo(h, newSigner(), id);
    h.notified.length = 0;
    const started = Date.now();
    const summary = await h.issuer.onPassUpdate(0n, MAX);
    expect(summary).toMatchObject({ updated: 3, burned: [], rotated: [] });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(new Set(h.notified.map((n) => n.ctx.token.tokenId))).toEqual(new Set(["1", "7", "9000000000000000000000"]));
    expect(h.errors).toEqual([]);
  });

  it("with nothing issued it does nothing", async () => {
    const h = buildHarness();
    expect(await h.issuer.onPassUpdate(0n, MAX)).toEqual({ updated: 0, burned: [], rotated: [] });
  });

  it("a pass store with no tokenIds() index refuses the range by name, and no pass is touched", async () => {
    const stores = memoryStores();
    const { tokenIds: _dropped, ...passes } = stores.passes;
    const h = buildHarness({ stores: { ...stores, passes } });
    await issuePassTo(h, newSigner(), "1");
    h.notified.length = 0;
    const err = await h.issuer.onPassUpdate(0n, MAX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IssuerError);
    expect((err as IssuerError).code).toBe("invalid_request");
    expect((err as IssuerError).message).toMatch(/maxBatchRange/);
    expect(h.notified).toHaveLength(0);
  });

  it("one id past the top of the range is refused as an id, not walked", async () => {
    const h = buildHarness();
    await expect(h.issuer.onPassUpdate(0n, MAX + 1n)).rejects.toThrow();
  });
});
