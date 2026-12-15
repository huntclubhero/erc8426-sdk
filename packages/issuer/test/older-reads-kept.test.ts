import { describe, expect, it } from "vitest";
import { getAddress, isAddressEqual, recoverMessageAddress, zeroAddress, type Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { rental4907, type ControllerReader, type CreateIssuerOptions, type PassRecord, type SignatureVerifier } from "@erc8426/issuer";

import { TOKEN_ID, buildHarness, newSigner, proof } from "./helpers.js";
import { History, ID, acquire, act, expectNotOwner, expectReadFailed, linksOf, recordOf, rotation, world, type World } from "./older-reads-world.js";

/// 0.9.0, the second of four files. Through 0.8.1 a retired pass kept no
///  block.
///
///  Now the block of the read or the transfer log that retired stays on the
///  record while the pass is issued to no one (`PassRecord.lost`), with the
///  account that read found entitled where it found one. A claim, a rotation
///  request or a signed action read before that block is a failed read and
///  issues nothing, except that the account found is served on an earlier
///  read that still finds it, with a pass dated with the block kept.

const SIGNED_ONLY: Partial<CreateIssuerOptions> = { actions: { levelUp: { description: "Level up", execute: () => ({ ok: true }) } }, capability: { enabled: false } };

/// The seller claims at block 100 and sells to the buyer at block 110.
async function sold(overrides: Partial<CreateIssuerOptions> = {}) {
  const h = world(overrides);
  const seller = newSigner();
  const buyer = newSigner();
  h.chain.own(100n, seller.address);
  const first = await acquire(h, seller);
  expect(first.res.status).toBe(200);
  const sellerLinks = overrides.mode === "public" ? {} : await linksOf(h);
  const issued = await recordOf(h);
  h.chain.own(110n, buyer.address);
  return { h, seller, buyer, sellerLinks, issued };
}
/// The same, and then the transfer log of block 110 reaches the issuer.
async function soldAndLogged(overrides: Partial<CreateIssuerOptions> = {}) {
  const s = await sold(overrides);
  expect(await s.h.issuer.onTransfer(TOKEN_ID, s.seller.address, s.buyer.address, 110n)).toBe(true);
  return { ...s, retired: await recordOf(s.h) };
}
/// The same, and then the issuer's own read at block 112 finds the sale:
///  the seller's link is refused and retired by it.
async function soldAndRead(overrides: Partial<CreateIssuerOptions> = {}) {
  const s = await sold(overrides);
  s.h.chain.mineTo(112n);
  await expectNotOwner(await s.h.post(s.sellerLinks.feed!, {}));
  return { ...s, retired: await recordOf(s.h) };
}

/// Nothing was issued: the record is as the retirement left it.
async function nothingIssued(h: World, retired: PassRecord): Promise<void> {
  const now = await recordOf(h);
  expect(now.lastIssuedTo).toBeNull();
  expect(now.serial).toBe(retired.serial);
  expect(now.generation).toBe(retired.generation);
  expect(now.lost).toEqual(retired.lost);
}

describe("0.9.0: the block that retired a pass is kept (ERC-721)", () => {
  it("a transfer log keeps its block and no account", async () => {
    const { retired } = await soldAndLogged();
    expect(retired.lastIssuedTo).toBeNull();
    expect(retired.lost).toEqual({ block: "110", generation: retired.generation });
  });

  it("the issuer's own read keeps the block it was taken at, and the account it found entitled in the holder's place", async () => {
    const { buyer, retired } = await soldAndRead();
    expect(retired.lastIssuedTo).toBeNull();
    expect(retired.lost).toEqual({ block: "112", found: buyer.address, generation: retired.generation });
  });

  it("after a transfer log, the seller's claim through a node behind the sale is a failed read and is issued nothing", async () => {
    const { h, seller, buyer, retired } = await soldAndLogged();
    h.chain.nodeAt(105n);
    const stale = await acquire(h, seller);
    await expectReadFailed(stale.res);
    expect(stale.body.formats).toBeUndefined();
    await nothingIssued(h, retired);
    // The node reaches the sale: the seller is refused as what it is, and
    // the buyer is served, dated at the read.
    h.chain.nodeBehind(0n);
    await expectNotOwner((await acquire(h, seller)).res);
    expect((await acquire(h, buyer)).res.status).toBe(200);
    const buyers = await recordOf(h);
    expect(buyers.lastIssuedTo).toBe(buyer.address);
    expect(buyers.issuedAtBlock).toBe("110");
    expect(buyers.lost).toBeUndefined();
  });

  it("after the issuer's own read, the same: the seller's claim through a node behind the sale is issued nothing", async () => {
    const { h, seller, retired } = await soldAndRead();
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, seller)).res);
    await nothingIssued(h, retired);
  });

  it("the seller's rotation request and signed action through that node are failed reads too, and nothing runs", async () => {
    for (const make of [soldAndLogged, soldAndRead]) {
      const { h, seller, retired } = await make();
      const ran = h.executed.length;
      h.chain.nodeAt(105n);
      await expectReadFailed(await rotation(h, seller));
      await expectReadFailed(await act(h, seller));
      expect(h.executed.length).toBe(ran);
      await nothingIssued(h, retired);
    }
  });

  it("a refusal on a read from before the block kept is a failed read: the buyer, through a node that has not seen it buy", async () => {
    // Also where the buyer is the account kept: being found at the block
    // kept serves it on an earlier read that finds it entitled, and makes
    // no verdict of an earlier read that does not.
    for (const make of [soldAndLogged, soldAndRead]) {
      const { h, buyer, retired } = await make();
      h.chain.nodeAt(109n);
      await expectReadFailed((await acquire(h, buyer)).res);
      await expectReadFailed(await act(h, buyer));
      await expectReadFailed(await rotation(h, buyer));
      await nothingIssued(h, retired);
    }
  });

  it("the account the kept read found entitled is served on an earlier read that still finds it, and its pass is dated with the block kept", async () => {
    const { h, seller, buyer } = await soldAndRead();
    // The kept block is 112. A backend one block under it answers: the buyer
    // owns there too (since 110).
    h.chain.nodeAt(111n);
    expect((await act(h, buyer)).status).toBe(200);
    expect((await rotation(h, buyer)).status).toBe(200);
    const served = await acquire(h, buyer);
    expect(served.res.status).toBe(200);
    const buyers = await recordOf(h);
    expect(buyers.lastIssuedTo).toBe(buyer.address);
    expect(buyers.issuedAtBlock).toBe("112");
    expect(buyers.datedByRead).toBe(true);
    expect(buyers.lost).toBeUndefined();
    // The date did not move back: the seller behind the new pass is still a
    // failed read, at a node that has seen the sale and at one that has not.
    await expectReadFailed((await acquire(h, seller)).res);
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, seller)).res);
    expect((await recordOf(h)).serial).toBe(buyers.serial);
    // And the buyer's own link acts through the node at 111.
    h.chain.nodeAt(111n);
    expect((await h.post((await linksOf(h)).feed!, {})).status).toBe(200);
  });

  it("only that account: any other account an earlier read finds entitled is a failed read", async () => {
    const { h, seller, retired } = await soldAndRead();
    expect(retired.lost?.found).not.toBe(seller.address);
    h.chain.nodeAt(109n);
    await expectReadFailed((await acquire(h, seller)).res);
    await nothingIssued(h, retired);
  });

  it("a read at or after the block kept is served as before: a first claim, dated at its own block", async () => {
    const { h, buyer } = await soldAndRead();
    h.chain.mineTo(115n);
    expect((await acquire(h, buyer)).res.status).toBe(200);
    const buyers = await recordOf(h);
    expect(buyers.issuedAtBlock).toBe("115");
    expect(buyers.lost).toBeUndefined();
  });

  it("the seller who buys back is served at once at the head, and never the retired URLs", async () => {
    const { h, seller, sellerLinks } = await soldAndRead();
    h.chain.own(120n, seller.address);
    expect((await h.post(sellerLinks.feed!, {})).status).toBe(404);
    expect((await acquire(h, seller)).res.status).toBe(200);
    expect((await linksOf(h)).feed).not.toBe(sellerLinks.feed);
    expect((await recordOf(h)).issuedAtBlock).toBe("120");
  });

  it("a burn the issuer's read finds keeps its block: the last owner, through a node behind the burn, is issued nothing", async () => {
    const h = world();
    const owner = newSigner();
    h.chain.own(100n, owner.address);
    expect((await acquire(h, owner)).res.status).toBe(200);
    const links = await linksOf(h);
    h.chain.own(110n, null);
    h.chain.mineTo(112n);
    expect((await h.post(links.feed!, {})).status).toBe(403);
    const burned = await recordOf(h);
    expect(burned.lastIssuedTo).toBeNull();
    expect(burned.lost).toEqual({ block: "112", generation: burned.generation });
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, owner)).res);
    await nothingIssued(h, burned);
  });

  it("a burn log keeps its block too", async () => {
    const h = world();
    const owner = newSigner();
    h.chain.own(100n, owner.address);
    expect((await acquire(h, owner)).res.status).toBe(200);
    h.chain.own(110n, null);
    expect(await h.issuer.onTransfer(TOKEN_ID, owner.address, zeroAddress, 110n)).toBe(true);
    const burned = await recordOf(h);
    expect(burned.lost).toEqual({ block: "110", generation: burned.generation });
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, owner)).res);
    await nothingIssued(h, burned);
  });
});

describe("0.9.0: the block kept only moves forward, and only by what was seen", () => {
  it("a later transfer log moves it, and the account found goes with the block it was found at", async () => {
    const { h, buyer, retired } = await soldAndRead();
    const third = newSigner();
    h.chain.own(115n, third.address);
    await h.issuer.onTransfer(TOKEN_ID, buyer.address, third.address, 115n);
    const moved = await recordOf(h);
    expect(moved.lost).toEqual({ block: "115", generation: moved.generation });
    expect(moved.generation).toBeGreaterThan(retired.generation);
    // The buyer, who was found at 112 and sold at 115, is no longer served
    // on a read from before the block kept.
    h.chain.nodeAt(113n);
    await expectReadFailed((await acquire(h, buyer)).res);
  });

  it("a transfer log from the block kept or an earlier one, delivered late, changes neither the block nor the account", async () => {
    const { h, seller, buyer, retired } = await soldAndRead();
    await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address, 110n);
    await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address, 112n);
    const after = await recordOf(h);
    expect(after.lost).toEqual({ block: "112", found: buyer.address, generation: after.generation });
    expect(retired.lost!.block).toBe("112");
    h.chain.nodeAt(111n);
    expect((await acquire(h, buyer)).res.status).toBe(200);
  });

  it("a transfer log with no block keeps what was kept", async () => {
    const { h, seller, buyer } = await soldAndRead();
    await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address);
    const after = await recordOf(h);
    expect(after.lost).toEqual({ block: "112", found: buyer.address, generation: after.generation });
  });

  it("a transfer log with no block, for a pass that is out, keeps nothing: the seller behind the sale is served as before (pass the log's block)", async () => {
    const { h, seller, buyer } = await sold();
    expect(await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address)).toBe(true);
    expect((await recordOf(h)).lost).toBeUndefined();
    h.chain.nodeAt(105n);
    expect((await acquire(h, seller)).res.status).toBe(200);
  });

  it("a refused read moves nothing, whoever it refuses and however new it is", async () => {
    const { h, retired } = await soldAndRead({ rateLimit: false });
    const stranger = newSigner();
    for (let block = 113n; block <= 120n; block++) {
      h.chain.mineTo(block);
      await expectNotOwner((await acquire(h, stranger)).res);
      await expectNotOwner(await act(h, stranger));
      await expectNotOwner(await rotation(h, stranger));
    }
    await nothingIssued(h, retired);
  });

  it("a member that a 0.8.1 instance carried onto a later record is not read: the generation tells", async () => {
    const { h, seller, retired } = await soldAndLogged();
    // As 0.8.1 writes a rotation: every member it does not know is copied.
    await h.issuer.stores.passes.put({ ...retired, generation: retired.generation + 1, serial: "written-by-0.8.1" });
    h.chain.nodeAt(105n);
    expect((await acquire(h, seller)).res.status).toBe(200);
    expect((await recordOf(h)).lost).toBeUndefined();
  });
});

describe("0.9.0: who waits behind the block kept, for how long, and that it ends by itself", () => {
  it("staggered backends, one and two blocks behind the read that retired: the account found does not wait at all", async () => {
    for (const behind of [1n, 2n]) {
      const { h, buyer } = await soldAndRead();
      h.chain.nodeBehind(behind);
      expect((await acquire(h, buyer)).res.status, `${behind} behind`).toBe(200);
      expect((await recordOf(h)).issuedAtBlock).toBe("112");
    }
  });

  it("where the read that retired found nobody (an exclusive rental that started), the renter waits until its backend reaches the block kept: one block here", async () => {
    const h = world({ entitlement: rental4907() });
    const house = newSigner();
    const guest = newSigner();
    h.chain.own(100n, house.address);
    expect((await acquire(h, house)).res.status).toBe(200);
    h.chain.rent(120n, guest.address);
    h.chain.mineTo(122n);
    // A stranger's refused proof is the read that finds the owner no longer
    // entitled. The owner is still the owner, and not entitled: nobody found.
    await expectNotOwner(await act(h, newSigner()));
    const retired = await recordOf(h);
    expect(retired.lost).toEqual({ block: "122", generation: retired.generation });
    // The renter's backend is one block behind.
    h.chain.nodeAt(121n);
    await expectReadFailed((await acquire(h, guest)).res);
    await nothingIssued(h, retired);
    // The chain moves one block: that backend is at 122 now.
    h.chain.mineTo(123n);
    h.chain.nodeAt(122n);
    expect((await acquire(h, guest)).res.status).toBe(200);
    expect((await recordOf(h)).lastIssuedTo).toBe(guest.address);
  });

  it("a rental that passed to another renter: the owner is read at the block of the loss, is not entitled there, and is not kept", async () => {
    const h = world({ entitlement: rental4907() });
    const house = newSigner();
    const first = newSigner();
    const second = newSigner();
    h.chain.own(100n, house.address);
    h.chain.rent(100n, first.address);
    expect((await acquire(h, first)).res.status).toBe(200);
    h.chain.rent(120n, second.address);
    h.chain.mineTo(122n);
    await expectNotOwner(await act(h, newSigner()));
    const retired = await recordOf(h);
    expect(retired.lastIssuedTo).toBeNull();
    expect(retired.lost).toEqual({ block: "122", generation: retired.generation });
    // The second renter is served once its node has reached the block kept.
    expect((await acquire(h, second)).res.status).toBe(200);
  });

  it("after a transfer log nobody waits who could have been served before: the buyer did not own before the log's block", async () => {
    // Backends at 110, 111 and 112, with the chain at 113, all serve the buyer.
    for (const at of [110n, 111n, 112n]) {
      const { h, buyer } = await soldAndLogged();
      h.chain.mineTo(113n);
      h.chain.nodeAt(at);
      expect((await acquire(h, buyer)).res.status, `backend at ${at}`).toBe(200);
      expect((await recordOf(h)).issuedAtBlock).toBe(at.toString());
    }
  });

  it("GRIEF: a stranger's requests at every new head do not keep the true owner's claim or rotation failing, with an account found or with none", async () => {
    for (const make of [soldAndRead, soldAndLogged]) {
      // With no rate limit: the stranger is held back by nothing.
      const { h, buyer, retired } = await make({ rateLimit: false });
      const stranger = newSigner();
      const kept = BigInt(retired.lost!.block);
      const behind = retired.lost!.found ? kept - 1n : kept;
      for (let block = kept + 1n; block <= kept + 8n; block++) {
        h.chain.mineTo(block);
        h.chain.nodeBehind(0n);
        await expectNotOwner((await acquire(h, stranger)).res);
        await expectNotOwner(await act(h, stranger));
        await expectNotOwner(await rotation(h, stranger));
        // The owner's backend is far behind the stranger's: one block under
        // the block kept where the owner was found there, at it otherwise.
        h.chain.nodeAt(behind);
        expect((await rotation(h, buyer)).status, `rotation, stranger at ${block}`).toBe(200);
      }
      h.chain.nodeAt(behind);
      expect((await acquire(h, buyer)).res.status).toBe(200);
      const buyers = await recordOf(h);
      // And once the pass is out, the stranger's requests at the head do not
      // move its date, so the owner's rotation through the same backend
      // still goes through.
      for (let block = kept + 9n; block <= kept + 12n; block++) {
        h.chain.mineTo(block);
        h.chain.nodeBehind(0n);
        await expectNotOwner((await acquire(h, stranger)).res);
        await expectNotOwner(await act(h, stranger));
      }
      expect((await recordOf(h)).heldAtBlock).toBe(buyers.heldAtBlock);
      expect((await recordOf(h)).issuedAtBlock).toBe(buyers.issuedAtBlock);
      h.chain.nodeAt(kept);
      expect((await rotation(h, buyer)).status).toBe(200);
    }
  });

  it("a reorganization that lowers the head below the block kept: the account the new chain makes the owner waits at most its depth, and it ends by itself", async () => {
    const { h, seller, retired } = await soldAndRead();
    // The sale at 110 is dropped: on the new chain the seller never sold.
    h.chain.cutBackTo(108n);
    const waited: bigint[] = [];
    for (let block = 108n; ; block++) {
      h.chain.mineTo(block);
      const res = (await acquire(h, seller)).res;
      if (res.status === 200) break;
      await expectReadFailed(res);
      waited.push(block);
      expect(block).toBeLessThan(120n);
    }
    // Blocks 108 to 111: the block kept (112) minus the new head, four.
    expect(waited).toEqual([108n, 109n, 110n, 111n]);
    expect(retired.lost!.block).toBe("112");
    const sellers = await recordOf(h);
    expect(sellers.lastIssuedTo).toBe(seller.address);
    expect(sellers.issuedAtBlock).toBe("112");
  });

  it("a reorganization after which the account found is the owner again does not make it wait", async () => {
    const { h, buyer } = await soldAndRead();
    h.chain.cutBackTo(108n);
    // The sale lands again, a block earlier.
    h.chain.own(109n, buyer.address);
    expect((await acquire(h, buyer)).res.status).toBe(200);
    expect((await recordOf(h)).issuedAtBlock).toBe("112");
  });
});

describe("0.9.0: the block kept, public configuration", () => {
  it("the manifest through a node behind the sale is a failed read after the log, and is served to no one", async () => {
    const h = world({ mode: "public" });
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.own(100n, seller.address);
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`)).status).toBe(200);
    expect((await recordOf(h)).lastIssuedTo).toBe(seller.address);
    h.chain.own(110n, buyer.address);
    await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address, 110n);
    const retired = await recordOf(h);
    h.chain.nodeAt(105n);
    await expectReadFailed(await h.get(`/wallet-pass/${TOKEN_ID}`));
    await nothingIssued(h, retired);
    h.chain.nodeBehind(0n);
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`)).status).toBe(200);
    expect((await recordOf(h)).lastIssuedTo).toBe(buyer.address);
  });
});

describe("0.9.0: the block kept, ERC-1155", () => {
  async function left(overrides: Partial<CreateIssuerOptions> = {}) {
    const h = world({ standard: "erc1155", ...overrides });
    const seller = newSigner();
    h.chain.hold(100n, seller.address, 1n);
    const first = await acquire(h, seller, ID);
    expect(first.res.status).toBe(200);
    // Out at 110. The holdings check at 112 finds it.
    h.chain.hold(110n, seller.address, 0n);
    h.chain.mineTo(112n);
    const summary = await h.issuer.checkHoldings(ID);
    return { h, seller, summary, lost: await recordOf(h, seller.address) };
  }

  it("a retired pass keeps the block of the read that found the account short, and the account's claim through a node behind it is issued nothing", async () => {
    const { h, seller, summary, lost } = await left();
    expect(summary.retired).toEqual([seller.address]);
    expect(lost.lastIssuedTo).toBeNull();
    expect(lost.lost).toEqual({ block: "112", generation: lost.generation });
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, seller, ID)).res);
    await expectReadFailed(await act(h, seller, "levelUp", ID));
    const now = await recordOf(h, seller.address);
    expect(now.lastIssuedTo).toBeNull();
    expect(now.serial).toBe(lost.serial);
    // It holds again at 120: a first claim at the head.
    h.chain.hold(120n, seller.address, 1n);
    h.chain.nodeBehind(0n);
    expect((await acquire(h, seller, ID)).res.status).toBe(200);
    const back = await recordOf(h, seller.address);
    expect(back.lastIssuedTo).toBe(seller.address);
    expect(back.lost).toBeUndefined();
  });

  it("a dark pass keeps it too: a claim through a node behind the loss does not bring the pass back", async () => {
    const { h, seller, summary, lost } = await left(SIGNED_ONLY);
    expect(summary.dark).toEqual([seller.address]);
    expect(lost.dark).toBe(true);
    expect(lost.lost).toEqual({ block: "112", generation: lost.generation });
    h.notified.length = 0;
    h.chain.nodeAt(105n);
    const stale = await acquire(h, seller, ID);
    await expectReadFailed(stale.res);
    expect(stale.body.formats).toBeUndefined();
    expect((await recordOf(h, seller.address)).dark).toBe(true);
    expect(h.notified).toEqual([]);
  });

  it("nor does a holdings check through that node, and a real return at the head brings it back", async () => {
    const { h, seller, lost } = await left(SIGNED_ONLY);
    h.notified.length = 0;
    h.chain.nodeAt(105n);
    expect((await h.issuer.checkHoldings(ID)).revived).toEqual([]);
    expect((await recordOf(h, seller.address)).dark).toBe(true);
    expect(h.notified).toEqual([]);
    h.chain.hold(120n, seller.address, 1n);
    h.chain.nodeBehind(0n);
    expect((await h.issuer.checkHoldings(ID)).revived).toEqual([seller.address]);
    const back = await recordOf(h, seller.address);
    expect(back.dark).toBeUndefined();
    expect(back.serial).toBe(lost.serial);
    expect(back.issuedAtBlock).toBe("120");
    expect(back.lost).toBeUndefined();
  });

  it("a member left on a pass that a 0.8.1 instance issued again is not read while that pass is out", async () => {
    const { h, seller, lost } = await left();
    // 0.8.1 serves the account's next claim, at block 120, on this record:
    // it sets the holder and the date, and leaves the member it does not know.
    h.chain.hold(120n, seller.address, 1n);
    await h.issuer.stores.passes.put({ ...lost, lastIssuedTo: seller.address, issuedAtBlock: "120", datedByRead: true });
    // The holder's own claim through a node at 105, where it held too, is
    // served its pass, as before 0.9.0.
    h.chain.nodeAt(105n);
    expect((await acquire(h, seller, ID)).res.status).toBe(200);
    const now = await recordOf(h, seller.address);
    expect(now.lastIssuedTo).toBe(seller.address);
    expect(now.serial).toBe(lost.serial);
  });

  it("the transfer log's own block is kept where the account holds again by the time the log is read", async () => {
    const h = world({ standard: "erc1155" });
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.hold(100n, seller.address, 1n);
    expect((await acquire(h, seller, ID)).res.status).toBe(200);
    // Out at 110, back at 115, and only then does the log of 110 arrive.
    h.chain.hold(110n, seller.address, 0n);
    h.chain.hold(115n, seller.address, 1n);
    expect(await h.issuer.onTransfer(ID, seller.address, buyer.address, 110n)).toBe(true);
    const lost = await recordOf(h, seller.address);
    expect(lost.lastIssuedTo).toBeNull();
    expect(lost.lost).toEqual({ block: "110", generation: lost.generation });
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, seller, ID)).res);
    h.chain.nodeBehind(0n);
    expect((await acquire(h, seller, ID)).res.status).toBe(200);
  });
});

describe("0.9.0: the block kept, after a change of control of a contract account", () => {
  const ACCOUNT = getAddress("0x00000000000000000000000000000000000acc82");

  /// A contract account that owns the token throughout, and whose controller
  ///  changes at a block. Every read is answered by the state of its block.
  function controlled() {
    const chain = new History();
    const steps: { from: bigint; controller: Address }[] = [];
    const controllerAt = (named: bigint | undefined): Address | null => {
      const block = named === undefined ? chain.top - chain.behind.tag : named;
      if (named !== undefined && named > chain.top - chain.behind.head) throw new Error("header not found");
      let controller: Address | null = null;
      for (const step of steps) if (step.from <= block) controller = step.controller;
      return controller;
    };
    const readController: ControllerReader = async (_account, at) => controllerAt(at.blockNumber);
    const verifier: SignatureVerifier = {
      async verify({ message, signature, blockNumber }) {
        const controller = controllerAt(blockNumber);
        return controller !== null && isAddressEqual(await recoverMessageAddress({ message, signature }), controller);
      },
    };
    const h = { ...buildHarness({ chain, verifier, contractAccounts: { readController } }), chain };
    chain.own(90n, ACCOUNT);
    return {
      h,
      handTo(next: Address, block: bigint) {
        steps.push({ from: block, controller: next });
        chain.mineTo(block);
      },
      async claimAs(signer: PrivateKeyAccount): Promise<Response> {
        const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${ACCOUNT}`);
        const { message } = (await res.json()) as { message: string };
        return h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await signer.signMessage({ message }) }));
      },
    };
  }

  it("the previous controller, answered by a node behind the change, is issued nothing; the new controller is served once its node has reached the block kept", async () => {
    const w = controlled();
    const alice = newSigner();
    const bob = newSigner();
    w.handTo(alice.address, 95n);
    w.h.chain.mineTo(100n);
    expect((await w.claimAs(alice)).status).toBe(200);
    const link = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    // Block 110: the account changes hands. A tap at 112 finds it.
    w.handTo(bob.address, 110n);
    w.h.chain.mineTo(112n);
    // The account still holds: control_changed, 409 (control-changed.test.ts).
    expect((await w.h.post(link, {})).status).toBe(409);
    const retired = (await w.h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(retired.lastIssuedTo).toBeNull();
    // The account itself still holds the token, so no account is kept: a
    // claim on an earlier read would be signed by whoever controlled it then.
    expect(retired.lost).toEqual({ block: "112", generation: retired.generation });
    // Alice, through a node at 105, where she still controls the account.
    w.h.chain.nodeAt(105n);
    const stale = await w.claimAs(alice);
    expect(stale.status).toBe(503);
    const now = (await w.h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(now.lastIssuedTo).toBeNull();
    expect(now.serial).toBe(retired.serial);
    // Bob, one block behind the block kept: he waits.
    w.h.chain.nodeAt(111n);
    expect((await w.claimAs(bob)).status).toBe(503);
    // His node reaches it.
    w.h.chain.nodeAt(112n);
    expect((await w.claimAs(bob)).status).toBe(200);
    const bobs = (await w.h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(bobs.controller).toBe(bob.address);
    expect(bobs.lost).toBeUndefined();
  });
});

describe("0.9.0: the account kept, where contract accounts are followed", () => {
  const BOUGHT = getAddress("0x00000000000000000000000000000000000acc83");

  it("a contract account that was found entitled at the block kept still waits for its node to reach it: its control would be read at the earlier block", async () => {
    const chain = new History();
    // The buying account is controlled by Alice throughout. An account that
    // is not it signs with its own key.
    const alice = newSigner();
    const readController: ControllerReader = async (account) => (isAddressEqual(account, BOUGHT) ? alice.address : null);
    const verifier: SignatureVerifier = {
      async verify({ address, message, signature }) {
        const signer = await recoverMessageAddress({ message, signature });
        return isAddressEqual(signer, isAddressEqual(address, BOUGHT) ? alice.address : address);
      },
    };
    const h: World = { ...buildHarness({ chain, verifier, contractAccounts: { readController } }), chain };
    const seller = newSigner();
    chain.own(100n, seller.address);
    expect((await acquire(h, seller)).res.status).toBe(200);
    const sellerLinks = await linksOf(h);
    chain.own(110n, BOUGHT);
    chain.mineTo(112n);
    await expectNotOwner(await h.post(sellerLinks.feed!, {}));
    const retired = await recordOf(h);
    expect(retired.lost).toEqual({ block: "112", found: BOUGHT, generation: retired.generation });
    const claimAs = async (): Promise<Response> => {
      const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${BOUGHT}`);
      const { message } = (await res.json()) as { message: string };
      return h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await alice.signMessage({ message }) }));
    };
    // One block under the block kept: the account owns there, and waits.
    chain.nodeAt(111n);
    await expectReadFailed(await claimAs());
    await nothingIssued(h, retired);
    chain.nodeAt(112n);
    expect((await claimAs()).status).toBe(200);
    expect((await recordOf(h)).controller).toBe(alice.address);
  });

  it("twin: with the same option set, a buyer that signs with its own key is served on the earlier read", async () => {
    const { h, buyer } = await soldAndRead({ contractAccounts: { readController: async () => null } });
    h.chain.nodeAt(111n);
    expect((await acquire(h, buyer)).res.status).toBe(200);
    expect((await recordOf(h)).issuedAtBlock).toBe("112");
  });
});

describe("0.9.0: the block kept, and what it leaves", () => {
  it("LIMIT, documented: a change of owner after the block kept that nothing has shown the issuer is not known to it, and a claim is then judged by its own read; the first read at the head corrects it", async () => {
    const { h, buyer, retired } = await soldAndRead({ rateLimit: false });
    expect(retired.lost).toEqual({ block: "112", found: buyer.address, generation: retired.generation });
    // Block 115: the token moves on. No log reaches the issuer and nobody
    // has claimed. Somebody else is refused at the head, which names nobody.
    const next = newSigner();
    h.chain.own(115n, next.address);
    h.chain.mineTo(118n);
    await expectNotOwner((await acquire(h, newSigner())).res);
    await nothingIssued(h, retired);
    // A claim read at block 113, at or after the block kept, is judged by
    // that read, as every claim was before 0.9.0.
    h.chain.nodeAt(113n);
    expect((await acquire(h, buyer)).res.status).toBe(200);
    const served = await recordOf(h);
    expect(served.lastIssuedTo).toBe(buyer.address);
    expect(served.issuedAtBlock).toBe("113");
    // The first read at the head corrects it: refused, and retired with the
    // account that owns now kept in its place.
    h.chain.nodeBehind(0n);
    await expectNotOwner(await h.post((await linksOf(h)).feed!, {}));
    const after = await recordOf(h);
    expect(after.lastIssuedTo).toBeNull();
    expect(after.lost).toEqual({ block: "118", found: next.address, generation: after.generation });
  });
});

describe("0.9.0: the block kept, and what cannot be compared", () => {
  it("LIMIT, as before: with a reader that names no head a retired pass keeps no block, and the seller behind the sale is served", async () => {
    const h = buildHarness();
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.setOwner(TOKEN_ID, seller.address);
    const first = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${seller.address}`);
    const { message } = (await first.json()) as { message: string };
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await seller.signMessage({ message }) }))).status).toBe(200);
    const link = new URL((await h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    h.chain.setOwner(TOKEN_ID, buyer.address);
    expect((await h.post(link, {})).status).toBe(403);
    const retired = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(retired.lastIssuedTo).toBeNull();
    expect(retired.lost).toBeUndefined();
    // A node that has not seen the sale answers.
    h.chain.setOwner(TOKEN_ID, seller.address);
    const again = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${seller.address}`);
    const next = (await again.json()) as { message: string };
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message: next.message, signature: await seller.signMessage({ message: next.message }) }))).status).toBe(200);
  });
});
