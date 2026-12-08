import { describe, expect, it } from "vitest";
import { getAddress, isAddressEqual, recoverMessageAddress, type Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { ControllerReader, SignatureVerifier } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, newSigner, proof, type Harness } from "./helpers.js";

/// Review round 3 (reviewer 3): the two controller reads that are taken AT
///  a named block, and what that buys.
///
///  issuer.ts reads the controller a claim is admitted under "at the block
///  the claim was admitted at" (`claimController`), and reads a change of
///  controller "again at a named head" before it retires a pass
///  (`loseControlIfVerified`). With either read made at the reader's own tag
///  instead (the block argument dropped, in memory), no test of
///  packages/issuer/test or of the e2e files for contract accounts failed:
///  the existing tests of a node behind put the HEAD behind too, where the
///  comparison of the head with the pass's date already decides. These two
///  put only the unnamed reads behind (a provider whose head comes from a
///  node at the tip and whose plain reads come from one that is not), which
///  is the case the named block is for. Each fails with its block argument
///  dropped.

class HeadChain extends FakeChain {
  head = 100n;
  async blockNumber(): Promise<bigint> {
    return this.head;
  }
}

const ACCOUNT = getAddress("0x00000000000000000000000000000000000acc02");

/// A contract account whose controller changes at a block. A read that
///  names a block is answered by the state of that block. A read that names
///  none is answered by a node that may be behind the change.
function world() {
  let controller: Address | null = null;
  let previous: Address | null = null;
  let changedAt = 0n;
  let unnamedBehind = false;
  const reads: (bigint | undefined)[] = [];
  const readController: ControllerReader = async (_account, at) => {
    reads.push(at.blockNumber);
    if (at.blockNumber === undefined) return unnamedBehind ? previous : controller;
    return at.blockNumber >= changedAt ? controller : previous;
  };
  // The account's ERC-1271 check, at the tip: whoever controls it now.
  const verifier: SignatureVerifier = {
    async verify({ message, signature }) {
      return controller !== null && isAddressEqual(await recoverMessageAddress({ message, signature }), controller);
    },
  };
  const chain = new HeadChain();
  const h = buildHarness({ chain, verifier, contractAccounts: { readController } });
  chain.setOwner(TOKEN_ID, ACCOUNT);
  return {
    h,
    chain,
    reads,
    handTo(next: Address, atBlock: bigint) {
      previous = controller;
      controller = next;
      changedAt = atBlock;
    },
    unnamedReadsBehind(on: boolean) {
      unnamedBehind = on;
    },
    record: async () => (await h.issuer.stores.passes.get(TOKEN_ID))!,
  };
}

async function claimAs(h: Harness, signer: PrivateKeyAccount): Promise<Response> {
  const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${ACCOUNT}`);
  const { message } = (await res.json()) as { message: string };
  return h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await signer.signMessage({ message }) }));
}

describe("review 3: the controller reads taken at a named block, with only the unnamed reads behind", () => {
  it("a claim: the new controller's claim rotates, though a plain read would still name the previous controller", async () => {
    const w = world();
    const alice = newSigner();
    const bob = newSigner();
    w.handTo(alice.address, 0n);
    w.chain.head = 100n;
    expect((await claimAs(w.h, alice)).status).toBe(200);
    const alices = await w.record();
    expect(alices.controller).toBe(alice.address);

    w.handTo(bob.address, 110n);
    w.chain.head = 120n;
    w.unnamedReadsBehind(true);
    w.reads.length = 0;
    expect((await claimAs(w.h, bob)).status).toBe(200);
    // Read at the block the claim was admitted at, so it is Bob's claim
    // under Bob: the URLs rotate and what Alice holds stops resolving.
    // With the read at the tag it is "the same controller": nothing
    // rotates, and Bob is handed the links Alice still holds.
    expect(w.reads).toEqual([120n]);
    const bobs = await w.record();
    expect(bobs.controller).toBe(bob.address);
    expect(bobs.serial).not.toBe(alices.serial);
  });

  it("a loss: one stale plain read refuses the request it answered and takes nothing, because the change is read again at the head", async () => {
    const w = world();
    const alice = newSigner();
    const bob = newSigner();
    w.handTo(alice.address, 0n);
    w.chain.head = 100n;
    expect((await claimAs(w.h, alice)).status).toBe(200);
    w.handTo(bob.address, 110n);
    w.chain.head = 120n;
    expect((await claimAs(w.h, bob)).status).toBe(200);
    const bobs = await w.record();
    const link = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;

    // Bob taps. The plain controller read lands on a node behind the
    // change and names Alice; the head comes from a node at the tip.
    w.unnamedReadsBehind(true);
    w.chain.head = 125n;
    w.reads.length = 0;
    const res = await w.h.post(link, {});
    expect(res.status).toBe(503);
    expect(w.reads).toEqual([undefined, 125n]);
    const after = await w.record();
    expect(after.serial).toBe(bobs.serial);
    expect(after.lastIssuedTo).toBe(ACCOUNT);
    expect(w.h.executed).toEqual([]);

    // The next tap, answered at the tip, runs.
    w.unnamedReadsBehind(false);
    expect((await w.h.post(link, {})).status).toBe(200);
  });
});
