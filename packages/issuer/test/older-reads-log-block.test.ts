import { describe, expect, it } from "vitest";

import { TOKEN_ID, newSigner } from "./helpers.js";
import { acquire, recordOf, world } from "./older-reads-world.js";

/// 0.9.0. The block a transfer log keeps (`onTransfer`, ERC-721) is kept as
///  given. It is not compared with the head this issuer's reader names: an
///  indexer is often ahead of that node, and a block cut down to it would
///  serve the seller behind the sale. So a block this chain has not reached
///  (a log of the same address on another chain, a number that is not a
///  block) is kept too, and every claim on the token is a failed read until
///  the chain reaches it: pass this chain's own `log.blockNumber`.
describe("0.9.0: the block a transfer log keeps", () => {
  async function sold() {
    const h = world();
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.own(100n, seller.address);
    expect((await acquire(h, seller)).res.status).toBe(200);
    h.chain.own(110n, buyer.address);
    return { h, seller, buyer };
  }

  it("a block above the head this reader names is kept as given: the seller behind it is a failed read", async () => {
    const { h, seller, buyer } = await sold();
    h.chain.nodeAt(105n);
    expect(await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address, 110n)).toBe(true);
    expect((await recordOf(h)).lost?.block).toBe("110");
    expect((await acquire(h, seller)).res.status).toBe(503);
  });

  it("a block this chain has not reached is kept too, and the buyer's claim is a failed read until the chain reaches it", async () => {
    const { h, seller, buyer } = await sold();
    expect(await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address, 150n)).toBe(true);
    expect((await recordOf(h)).lost?.block).toBe("150");
    expect((await acquire(h, buyer)).res.status).toBe(503);
    h.chain.mineTo(150n);
    expect((await acquire(h, buyer)).res.status).toBe(200);
  });
});
