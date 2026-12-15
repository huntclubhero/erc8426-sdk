import { describe, expect, it } from "vitest";
import { ACQUIRE_ACTION } from "@erc8426/core";
import { delegateRegistry, memoryStores, rental4907, type CreateIssuerOptions } from "@erc8426/issuer";

import { newSigner } from "./helpers.js";
import { ID, acquire, act, expectNotOwner, expectReadFailed, linksOf, recordOf, rotation, voided, world } from "./older-reads-world.js";

/// 0.9.0, the first of four files. Gated acquisition: "a read that finds an
///  account in the set no longer entitled to the pass is an observation",
///  and the sentence does not ask whose request the read was taken for.
///  Through 0.8.1 the issuer acted on a refused proof only where the refused
///  account was the account the pass is issued to. So a sale that nobody
///  told the issuer about stayed unobserved through the buyer's signed
///  action and through any third account's refused proof, and when the token
///  came back the seller's old link acted again.
///
///  Each test under "is an observation" failed on 0.8.1. The ones under
///  "what it must not do" are their negative twins.

/// The seller claims at block 100 and sells to the buyer at block 110. No
///  transfer log reaches the issuer.
async function sold(overrides: Partial<CreateIssuerOptions> = {}) {
  const h = world(overrides);
  const seller = newSigner();
  const buyer = newSigner();
  h.chain.own(100n, seller.address);
  expect((await acquire(h, seller)).res.status).toBe(200);
  const sellerLinks = await linksOf(h);
  const issued = await recordOf(h);
  expect(issued.issuedAtBlock).toBe("100");
  h.chain.own(110n, buyer.address);
  h.notified.length = 0;
  return { h, seller, buyer, sellerLinks, issued };
}

describe("0.9.0: a read taken for another account's request is an observation (ERC-721, default entitlement)", () => {
  it("the buyer's signed action retires the seller's pass, and the seller's old link stays dead when the token comes back", async () => {
    const { h, seller, buyer, sellerLinks, issued } = await sold();
    expect((await act(h, buyer)).status).toBe(200);
    const after = await recordOf(h);
    expect(after.lastIssuedTo).toBeNull();
    expect(after.serial).not.toBe(issued.serial);
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
    // Block 120: the token comes back. Nothing else happened in between.
    h.chain.own(120n, seller.address);
    expect((await h.post(sellerLinks.feed!, {})).status).toBe(404);
  });

  it.each(["claim", "signed action", "rotation request"] as const)("a third account's refused %s retires the seller's pass", async (kind) => {
    const { h, seller, sellerLinks, issued } = await sold();
    const stranger = newSigner();
    const res = kind === "claim" ? (await acquire(h, stranger)).res : kind === "signed action" ? await act(h, stranger) : await rotation(h, stranger);
    // The read is at the head, after the block the pass is dated with: the
    // refusal is a verdict on the stranger.
    await expectNotOwner(res);
    expect((await recordOf(h)).lastIssuedTo).toBeNull();
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
    h.chain.own(120n, seller.address);
    expect((await h.post(sellerLinks.feed!, {})).status).toBe(404);
  });

  it("the buyer's rotation request retires the seller's pass, and the record is not left issued to the seller", async () => {
    const { h, seller, buyer, sellerLinks, issued } = await sold();
    expect((await rotation(h, buyer)).status).toBe(200);
    const after = await recordOf(h);
    expect(after.lastIssuedTo).toBeNull();
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
    // The card is told that the token changed hands, not that its links
    // were reset by its holder.
    for (const n of voided(h, issued.serial)) expect(n.ctx.content.supersededReason).toBe("transfer");
    h.chain.own(120n, seller.address);
    expect((await h.post(sellerLinks.feed!, {})).status).toBe(404);
    // The seller's next claim is a first claim, with new links.
    expect((await acquire(h, seller)).res.status).toBe(200);
    expect((await linksOf(h)).feed).not.toBe(sellerLinks.feed);
  });
});

describe("0.9.0: a read taken for another account's request, and what it must not do", () => {
  it("while the holder still owns, another account's requests retire nothing", async () => {
    const h = world();
    const holder = newSigner();
    const stranger = newSigner();
    h.chain.own(100n, holder.address);
    expect((await acquire(h, holder)).res.status).toBe(200);
    const issued = await recordOf(h);
    const links = await linksOf(h);
    h.chain.mineTo(110n);
    await expectNotOwner((await acquire(h, stranger)).res);
    await expectNotOwner(await act(h, stranger));
    await expectNotOwner(await rotation(h, stranger));
    const after = await recordOf(h);
    expect(after.serial).toBe(issued.serial);
    expect(after.lastIssuedTo).toBe(holder.address);
    expect(h.notified.filter((n) => n.ctx.content.voided === true)).toEqual([]);
    expect((await h.post(links.feed!, {})).status).toBe(200);
  });

  it("what it costs, in chain calls and in reads of the pass record, request by request", async () => {
    const stores = memoryStores();
    const get = stores.passes.get.bind(stores.passes);
    let gets = 0;
    stores.passes.get = (key) => (gets++, get(key));
    const h = world({ stores });
    const holder = newSigner();
    const stranger = newSigner();
    const buyer = newSigner();
    h.chain.own(100n, holder.address);
    const cost = async (request: () => Promise<Response>) => {
      const before = { ...h.chain.calls, gets };
      await request();
      return { ownerOf: h.chain.calls.ownerOf - before.ownerOf, blockNumber: h.chain.calls.blockNumber - before.blockNumber, record: gets - before.gets };
    };
    // A token with no pass: a refused signed action reads the chain once,
    // where 0.8.1 read the refused account's entitlement to acquire as well.
    expect(await cost(() => act(h, stranger))).toEqual({ ownerOf: 1, blockNumber: 0, record: 1 });
    expect((await acquire(h, holder)).res.status).toBe(200);
    // The holder's own signed action: its one chain read, as before, and one
    // read of the pass record, where 0.8.1 read none.
    expect(await cost(() => act(h, holder))).toEqual({ ownerOf: 1, blockNumber: 0, record: 1 });
    // Another account's refused signed action: its own read and the
    // holder's (0.8.1: two reads as well, the second of the refused account
    // again), and the record before and after the holder's read.
    expect(await cost(() => act(h, stranger))).toEqual({ ownerOf: 2, blockNumber: 0, record: 2 });
    // Another account's refused claim: the head, its read at the head and at
    // the tag (as before), and the holder's (one more than 0.8.1).
    expect(await cost(async () => (await acquire(h, stranger)).res)).toEqual({ ownerOf: 3, blockNumber: 1, record: 2 });
    // Another account's refused rotation request: the same (as many chain
    // calls as 0.8.1).
    expect(await cost(() => rotation(h, stranger))).toEqual({ ownerOf: 3, blockNumber: 1, record: 2 });
    expect((await recordOf(h)).lastIssuedTo).toBe(holder.address);
    // The request that finds the loss, once: its own read, the holder's at
    // the tag, then the head, the owner there, the holder there, and the
    // owner's entitlement there (who is kept as found).
    h.chain.own(110n, buyer.address);
    const found = await cost(() => act(h, buyer));
    expect({ ownerOf: found.ownerOf, blockNumber: found.blockNumber }).toEqual({ ownerOf: 5, blockNumber: 1 });
    const retired = await recordOf(h);
    expect(retired.lost).toEqual({ block: "110", found: buyer.address, generation: retired.generation });
    // After it: the account found pays nothing more, and any other account's
    // signed action is placed by one head.
    expect(await cost(() => act(h, buyer))).toEqual({ ownerOf: 1, blockNumber: 0, record: 1 });
    expect(await cost(() => act(h, stranger))).toEqual({ ownerOf: 1, blockNumber: 1, record: 2 });
  });

  it("a node behind the buyer's claim cannot take the buyer's pass through a third account's request, and that request is a failed read", async () => {
    const { h, buyer, issued } = await sold();
    expect((await acquire(h, buyer)).res.status).toBe(200);
    const buyers = await recordOf(h);
    expect(buyers.serial).not.toBe(issued.serial);
    expect(buyers.issuedAtBlock).toBe("110");
    const buyerLinks = await linksOf(h);
    h.notified.length = 0;
    // A node at block 105 answers: there the seller still owns, so the read
    // of the buyer's entitlement says "not entitled".
    h.chain.nodeAt(105n);
    const stranger = newSigner();
    await expectReadFailed((await acquire(h, stranger)).res);
    await expectReadFailed(await act(h, stranger));
    await expectReadFailed(await rotation(h, stranger));
    const after = await recordOf(h);
    expect(after.serial).toBe(buyers.serial);
    expect(after.lastIssuedTo).toBe(buyer.address);
    expect(h.notified).toEqual([]);
    // At the head the stranger is refused as what it is, and the buyer's
    // link acts.
    h.chain.nodeBehind(0n);
    await expectNotOwner(await act(h, stranger));
    expect((await h.post(buyerLinks.feed!, {})).status).toBe(200);
    expect((await recordOf(h)).serial).toBe(buyers.serial);
  });

  it("the seller's signed action through a node behind the buyer's claim is a failed read, and nothing runs", async () => {
    const { h, seller, buyer } = await sold();
    expect((await acquire(h, buyer)).res.status).toBe(200);
    const buyers = await recordOf(h);
    const ran = h.executed.length;
    h.notified.length = 0;
    h.chain.nodeAt(105n);
    await expectReadFailed(await act(h, seller));
    expect(h.executed.length).toBe(ran);
    expect((await recordOf(h)).serial).toBe(buyers.serial);
    expect((await recordOf(h)).lastIssuedTo).toBe(buyer.address);
    expect(h.notified).toEqual([]);
  });

  it("LIMIT, as before: where only the node that answers at the tag is behind, the seller's signed action runs, and the buyer's pass is not touched", async () => {
    const { h, seller, buyer } = await sold();
    expect((await acquire(h, buyer)).res.status).toBe(200);
    const buyers = await recordOf(h);
    h.notified.length = 0;
    // The head is named by a node at the newest block, where the buyer
    // owns: nothing tells the issuer that the seller's read is older.
    h.chain.behind = { tag: 5n, head: 0n };
    expect((await act(h, seller)).status).toBe(200);
    expect((await recordOf(h)).serial).toBe(buyers.serial);
    expect((await recordOf(h)).lastIssuedTo).toBe(buyer.address);
    expect(h.notified).toEqual([]);
  });
});

describe("0.9.0: a read taken for another account's request: who waits, and who can make whom wait", () => {
  it("staggered backends, one and two blocks behind the head: the buyer's signed action is served through each, and retires the seller's pass", async () => {
    for (const behind of [0n, 1n, 2n]) {
      const { h, buyer, issued } = await sold();
      h.chain.mineTo(112n);
      h.chain.nodeBehind(behind);
      expect((await act(h, buyer)).status, `${behind} behind`).toBe(200);
      const after = await recordOf(h);
      expect(after.lastIssuedTo).toBeNull();
      expect(after.lost).toEqual({ block: (112n - behind).toString(), found: buyer.address, generation: after.generation });
      expect(voided(h, issued.serial).length).toBeGreaterThan(0);
    }
  });

  it("a backend that has not seen the sale refuses the buyer as before (403), and the wait ends when it has", async () => {
    const { h, buyer } = await sold();
    h.chain.mineTo(112n);
    h.chain.nodeAt(109n);
    await expectNotOwner(await act(h, buyer));
    h.chain.nodeAt(110n);
    expect((await act(h, buyer)).status).toBe(200);
  });

  it("GRIEF: a stranger's requests, at the head and through nodes behind the holder's pass, take nothing from the holder and fail none of its requests", async () => {
    const h = world({ rateLimit: false });
    const before = newSigner();
    const holder = newSigner();
    const stranger = newSigner();
    h.chain.own(100n, before.address);
    h.chain.own(110n, holder.address);
    const first = await acquire(h, holder);
    expect(first.res.status).toBe(200);
    const issued = await recordOf(h);
    const links = await linksOf(h);
    const download = new URL(first.body.formats.apple).pathname;
    h.notified.length = 0;
    for (let block = 111n; block <= 118n; block++) {
      h.chain.mineTo(block);
      // The stranger through a node behind the holder's pass, then one a
      // block behind the head, then at the head.
      for (const at of [105n, block - 1n, block]) {
        h.chain.nodeAt(at);
        expect([403, 503]).toContain((await acquire(h, stranger)).res.status);
        expect([403, 503]).toContain((await act(h, stranger)).status);
        expect([403, 503]).toContain((await rotation(h, stranger)).status);
      }
      // The holder, through a backend one block behind the head.
      h.chain.nodeAt(block - 1n);
      expect((await act(h, holder)).status, `action at ${block}`).toBe(200);
      expect((await h.post(links.feed!, { attempt: block.toString() })).status, `link at ${block}`).toBe(200);
      expect((await h.get(download)).status, `download at ${block}`).toBe(200);
      expect((await acquire(h, holder)).res.status, `claim at ${block}`).toBe(200);
    }
    const after = await recordOf(h);
    expect(after.serial).toBe(issued.serial);
    expect(after.lastIssuedTo).toBe(holder.address);
    expect(h.notified.filter((n) => n.ctx.content.voided === true)).toEqual([]);
    // Its rotation, through the backend its last claim was read through,
    // goes through too: nothing the stranger did moved the date of its pass.
    expect(after.heldAtBlock).toBe("117");
    h.chain.nodeAt(117n);
    expect((await rotation(h, holder)).status).toBe(200);
  });
});

describe("0.9.0: a read taken for another account's request, under a rental (ERC-4907)", () => {
  async function rented(options: Parameters<typeof rental4907>[0] = {}) {
    const h = world({ entitlement: rental4907(options) });
    const house = newSigner();
    const guest = newSigner();
    h.chain.own(100n, house.address);
    h.chain.rent(100n, guest.address);
    expect((await acquire(h, guest)).res.status).toBe(200);
    const issued = await recordOf(h);
    expect(issued.lastIssuedTo).toBe(guest.address);
    h.notified.length = 0;
    return { h, house, guest, issued, guestLinks: await linksOf(h) };
  }

  it("once the rental is over, a stranger's refused proof retires the renter's pass: the read of the renter's own entitlement finds it", async () => {
    const { h, guest, issued, guestLinks } = await rented();
    // Block 140: the rental ends by time. No transaction, no event.
    h.chain.rent(140n, null);
    h.chain.mineTo(150n);
    await expectNotOwner((await acquire(h, newSigner())).res);
    expect((await recordOf(h)).lastIssuedTo).toBeNull();
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
    // The same guest rents again: the link from the first rental stays dead.
    h.chain.rent(160n, guest.address);
    expect((await h.post(guestLinks.feed!, {})).status).toBe(404);
  });

  it("once the rental is over, the owner's signed action retires the renter's pass too", async () => {
    const { h, house, issued } = await rented();
    h.chain.rent(140n, null);
    h.chain.mineTo(150n);
    expect((await act(h, house)).status).toBe(200);
    expect((await recordOf(h)).lastIssuedTo).toBeNull();
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
  });

  it("while the rental runs, nobody else's request touches the renter's pass: a stranger's refused proof, or the owner's action that the rental does not cover", async () => {
    const { h, house, guest, issued, guestLinks } = await rented({ actions: [ACQUIRE_ACTION, "feed", "water"] });
    h.chain.mineTo(120n);
    await expectNotOwner((await acquire(h, newSigner())).res);
    await expectNotOwner(await act(h, newSigner()));
    // levelUp is not covered by the rental, so the owner is entitled to it.
    expect((await act(h, house)).status).toBe(200);
    const after = await recordOf(h);
    expect(after.serial).toBe(issued.serial);
    expect(after.lastIssuedTo).toBe(guest.address);
    expect(h.notified.filter((n) => n.ctx.content.voided === true)).toEqual([]);
    expect((await h.post(guestLinks.feed!, {})).status).toBe(200);
  });

  it("an exclusive rental that starts ends the owner's pass at the next request by anyone", async () => {
    const h = world({ entitlement: rental4907() });
    const house = newSigner();
    const guest = newSigner();
    h.chain.own(100n, house.address);
    expect((await acquire(h, house)).res.status).toBe(200);
    const issued = await recordOf(h);
    h.chain.rent(120n, guest.address);
    h.notified.length = 0;
    await expectNotOwner(await act(h, newSigner()));
    expect((await recordOf(h)).lastIssuedTo).toBeNull();
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
  });
});

describe("0.9.0: a read taken for another account's request, under delegation", () => {
  it("an owner and a delegate who are both entitled never retire each other", async () => {
    const h = world({ entitlement: delegateRegistry() });
    const owner = newSigner();
    const delegate = newSigner();
    h.chain.own(100n, owner.address);
    h.chain.delegate(owner.address, delegate.address);
    expect((await acquire(h, owner)).res.status).toBe(200);
    const issued = await recordOf(h);
    h.chain.mineTo(110n);
    expect((await act(h, delegate)).status).toBe(200);
    expect((await rotation(h, owner)).status).toBe(200);
    expect((await act(h, delegate)).status).toBe(200);
    const after = await recordOf(h);
    expect(after.lastIssuedTo).toBe(owner.address);
    // Only the owner's own rotation replaced the card.
    expect(voided(h, issued.serial).every((n) => n.ctx.content.supersededReason === "reset")).toBe(true);
  });

  it("a delegate's pass is retired at the owner's next signed action once the delegation is revoked", async () => {
    const h = world({ entitlement: delegateRegistry() });
    const owner = newSigner();
    const delegate = newSigner();
    h.chain.own(100n, owner.address);
    h.chain.delegate(owner.address, delegate.address);
    // The delegate claims first: the pass is issued to it.
    expect((await acquire(h, delegate)).res.status).toBe(200);
    const issued = await recordOf(h);
    expect(issued.lastIssuedTo).toBe(delegate.address);
    h.chain.delegations.clear();
    h.chain.mineTo(110n);
    h.notified.length = 0;
    expect((await act(h, owner)).status).toBe(200);
    expect((await recordOf(h)).lastIssuedTo).toBeNull();
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
  });
});

describe("0.9.0: a rotation request that brings a retirement about", () => {
  it("is not refused behind the block of its own observation: a delegate of the new owner, with a block arriving in the middle of its request", async () => {
    const h = world({ entitlement: delegateRegistry() });
    const seller = newSigner();
    const buyer = newSigner();
    const delegate = newSigner();
    h.chain.own(100n, seller.address);
    expect((await acquire(h, seller)).res.status).toBe(200);
    const issued = await recordOf(h);
    h.chain.own(110n, buyer.address);
    h.chain.delegate(buyer.address, delegate.address);
    h.notified.length = 0;
    // The delegate's proof is admitted at block 110. Block 111 arrives before
    // the head is named for the seller's loss.
    let mined = false;
    h.chain.deliver = (kind, named) => {
      if (mined || kind !== "ownerOf" || named !== undefined) return;
      mined = true;
      h.chain.mineTo(111n);
    };
    expect((await rotation(h, delegate)).status).toBe(200);
    const after = await recordOf(h);
    expect(after.lastIssuedTo).toBeNull();
    // The loss was read at 111, and found the new owner there: not the
    // delegate, whose own read was at 110.
    expect(after.lost).toEqual({ block: "111", found: buyer.address, generation: after.generation });
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
  });
});

describe("0.9.0: a rotation request whose reads straddle nodes", () => {
  it("admitted at the head, then answered by a node behind the holder's pass: a failed read, and the holder's pass is not rotated", async () => {
    const h = world({ entitlement: delegateRegistry() });
    const before = newSigner();
    const holder = newSigner();
    const delegate = newSigner();
    h.chain.own(100n, before.address);
    h.chain.own(110n, holder.address);
    expect((await acquire(h, holder)).res.status).toBe(200);
    const issued = await recordOf(h);
    expect(issued.issuedAtBlock).toBe("110");
    // The delegate acts for whoever owns: for the holder now, and for the
    // owner before it at a node that has not seen the sale.
    h.chain.delegate(holder.address, delegate.address);
    h.chain.delegate(before.address, delegate.address);
    h.chain.mineTo(112n);
    h.notified.length = 0;
    // The proof is admitted at the head. Every read after that is answered
    // by a node at 107: it finds the holder not entitled, and cannot name a
    // head at or after the holder's pass.
    let admitted = false;
    h.chain.deliver = (kind, named) => {
      // The read at the head named for the proof has been taken.
      if (admitted || kind !== "ownerOf" || named === undefined) return;
      admitted = true;
      h.chain.nodeAt(107n);
    };
    await expectReadFailed(await rotation(h, delegate));
    const after = await recordOf(h);
    expect(after.serial).toBe(issued.serial);
    expect(after.lastIssuedTo).toBe(holder.address);
    expect(h.notified).toEqual([]);
  });
});

describe("0.9.0: the holder's own refusal for an action it may not take", () => {
  it("while it may still acquire, costs one more read and names no head: its pass is not looked at further", async () => {
    // The rental covers the pass and its links, and not levelUp.
    const h = world({ entitlement: rental4907({ actions: [ACQUIRE_ACTION, "feed", "water"] }) });
    const house = newSigner();
    const guest = newSigner();
    h.chain.own(100n, house.address);
    h.chain.rent(100n, guest.address);
    expect((await acquire(h, guest)).res.status).toBe(200);
    const issued = await recordOf(h);
    h.chain.mineTo(110n);
    const before = { ...h.chain.calls };
    await expectNotOwner(await act(h, guest));
    // Its own read (owner and user), and the read of its entitlement to
    // acquire (owner and user): no head, and nothing at a named block.
    expect({ ownerOf: h.chain.calls.ownerOf - before.ownerOf, userOf: h.chain.calls.userOf - before.userOf, blockNumber: h.chain.calls.blockNumber - before.blockNumber }).toEqual({ ownerOf: 2, userOf: 2, blockNumber: 0 });
    expect((await recordOf(h)).serial).toBe(issued.serial);
    expect((await recordOf(h)).lastIssuedTo).toBe(guest.address);
  });
});

describe("0.9.0: a read taken for another account's request, ERC-1155", () => {
  it("NOT COVERED, as before: another account's proof reads only that account, so the seller's pass waits for its own request, a holdings check or a transfer log", async () => {
    const h = world({ standard: "erc1155" });
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.hold(100n, seller.address, 1n);
    expect((await acquire(h, seller, ID)).res.status).toBe(200);
    const sellerLinks = await linksOf(h, seller.address);
    h.chain.hold(110n, seller.address, 0n);
    h.chain.hold(110n, buyer.address, 1n);
    h.notified.length = 0;
    expect((await acquire(h, buyer, ID)).res.status).toBe(200);
    expect((await act(h, buyer, "levelUp", ID)).status).toBe(200);
    await expectNotOwner((await acquire(h, newSigner(), ID)).res);
    expect((await recordOf(h, seller.address)).lastIssuedTo).toBe(seller.address);
    expect(h.notified.filter((n) => n.ctx.content.voided === true)).toEqual([]);
    // The holdings check is what observes there.
    expect((await h.issuer.checkHoldings(ID)).retired).toEqual([seller.address]);
    h.chain.hold(120n, seller.address, 1n);
    expect((await h.post(sellerLinks.feed!, {})).status).toBe(404);
  });
});
