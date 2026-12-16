import { describe, expect, it } from "vitest";
import type { TokenRef } from "@erc8426/core";
import type { Address } from "viem";
import { delegateRegistry } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, claim, newSigner, proof, signChallenge } from "./helpers.js";

/// 0.9.0. With a reader that names no head another account's request retires
///  nothing, so the holder's entitlement is not read for it: the answer could
///  change nothing, and a read that failed would fail the request.
class OwnerReadsCounted extends FakeChain {
  ownerReads = 0;
  failAfterDelegate = false;
  private failNext = false;
  override async ownerOf(token: TokenRef): Promise<Address | null> {
    this.ownerReads++;
    if (this.failNext) throw new Error("rpc unavailable");
    return super.ownerOf(token);
  }
  override async checkDelegateForERC721(input: { to: Address; from: Address }): Promise<boolean> {
    const answer = await super.checkDelegateForERC721(input);
    if (this.failAfterDelegate) this.failNext = true;
    return answer;
  }
}

describe("0.9.0: a reader that names no head, a delegate's signed action on the owner's pass", () => {
  it("reads the owner once, for the delegate's own entitlement, and runs where a further read of the owner would fail", async () => {
    const chain = new OwnerReadsCounted();
    const h = buildHarness({ chain, entitlement: delegateRegistry() });
    expect(typeof (chain as { blockNumber?: unknown }).blockNumber).toBe("undefined");
    const owner = newSigner();
    const delegate = newSigner();
    chain.setOwner(TOKEN_ID, owner.address);
    chain.delegate(owner.address, delegate.address);
    expect((await claim(h, owner)).res.status).toBe(200);

    chain.ownerReads = 0;
    const ok = await h.post(`/wallet-pass/${TOKEN_ID}/actions/levelUp`, {}, proof(await signChallenge(h, delegate, TOKEN_ID, "levelUp")));
    expect(ok.status).toBe(200);
    expect(chain.ownerReads).toBe(1);

    const ran = h.executed.length;
    const p = proof(await signChallenge(h, delegate, TOKEN_ID, "levelUp"));
    chain.failAfterDelegate = true;
    const res = await h.post(`/wallet-pass/${TOKEN_ID}/actions/levelUp`, {}, p);
    expect(res.status).toBe(200);
    expect(h.executed.length).toBe(ran + 1);
  });
});
