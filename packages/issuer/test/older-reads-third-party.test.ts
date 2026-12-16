import { describe, expect, it } from "vitest";
import type { CreateIssuerOptions } from "@erc8426/issuer";

import { newSigner } from "./helpers.js";
import { acquire, act, expectReadFailed, linksOf, recordOf, rotation, voided, world, type World } from "./older-reads-world.js";

/// 0.9.0: any verified request whose fresh read finds the holder no longer
///  entitled is an observation, whoever sent it. That holds where the read can
///  be placed after the one the pass is dated with. Two places where it
///  cannot, and what the issuer does there.

const SIGNED: Partial<CreateIssuerOptions> = { actions: { levelUp: { description: "Level up", execute: () => ({ ok: true }) }, feed: { description: "Feed", capability: true, bound: "one feed", execute: () => ({ ok: true }) } } };

/// The seller claims at block 100, sells at block 110, and the buyer claims
///  at the head.
async function boughtAndClaimed(h: World) {
  const seller = newSigner();
  const buyer = newSigner();
  const stranger = newSigner();
  h.chain.own(100n, seller.address);
  expect((await acquire(h, seller)).res.status).toBe(200);
  h.chain.own(110n, buyer.address);
  expect((await acquire(h, buyer)).res.status).toBe(200);
  return { seller, buyer, stranger, issued: await recordOf(h), links: await linksOf(h) };
}

describe("a reader that names no head: another account's request retires nothing", () => {
  /// With no head to name, a loss is borne out by a second read only, and a
  ///  node that lags answers the second time as it did the first. The
  ///  holder's own link and a claim by the account the chain names still act
  ///  on what they read; a request by anybody else does not, as through 0.8.1.
  for (const kind of ["claim", "signed action", "rotation request"] as const) {
    it(`a stranger's refused ${kind}, answered by a node behind the sale, leaves the buyer's pass as it is`, async () => {
      const h = world(SIGNED);
      Object.defineProperty(h.chain, "blockNumber", { value: undefined });
      const s = await boughtAndClaimed(h);
      h.chain.nodeAt(105n);
      const res = kind === "claim" ? (await acquire(h, s.stranger)).res : kind === "signed action" ? await act(h, s.stranger) : await rotation(h, s.stranger);
      expect(res.status).toBe(403);
      h.chain.nodeBehind(0n);
      const now = await recordOf(h);
      expect(now.lastIssuedTo).toBe(s.issued.lastIssuedTo);
      expect(now.serial).toBe(s.issued.serial);
      expect(voided(h, s.issued.serial)).toEqual([]);
      expect((await h.post(s.links.feed!, {})).status).toBe(200);
    });
  }

  it("the seller's own signed action through that node retires nothing either", async () => {
    const h = world(SIGNED);
    Object.defineProperty(h.chain, "blockNumber", { value: undefined });
    const s = await boughtAndClaimed(h);
    h.chain.nodeAt(105n);
    await act(h, s.seller);
    h.chain.nodeBehind(0n);
    const now = await recordOf(h);
    expect(now.lastIssuedTo).toBe(s.issued.lastIssuedTo);
    expect(now.serial).toBe(s.issued.serial);
    expect(voided(h, s.issued.serial)).toEqual([]);
  });
});

describe("a reader that names no head: the buyer's rotation request before the buyer claims", () => {
  /// As through 0.8.1. Nothing places the buyer's read after the pass, so it
  ///  retires nothing: the rotation replaces the pass's links and serial, and
  ///  the record stays with the account it was issued to, whose card is told
  ///  "reset". The buyer's claim then retires it. (With a reader that names
  ///  its head the same request retires the seller's pass outright: see
  ///  older-reads-observed.test.ts.)
  it("rotates the links, the record stays with the seller, and the buyer's claim then retires it", async () => {
    const h = world(SIGNED);
    Object.defineProperty(h.chain, "blockNumber", { value: undefined });
    const [seller, buyer] = [newSigner(), newSigner()];
    h.chain.own(100n, seller.address);
    expect((await acquire(h, seller)).res.status).toBe(200);
    const issued = await recordOf(h);
    h.chain.own(110n, buyer.address);
    expect((await rotation(h, buyer)).status).toBe(200);
    const rotated = await recordOf(h);
    expect(rotated.lastIssuedTo).toBe(seller.address);
    expect(rotated.serial).not.toBe(issued.serial);
    expect(voided(h, issued.serial).map((n) => n.ctx.content.supersededReason)).toContain("reset");
    expect((await acquire(h, buyer)).res.status).toBe(200);
    expect((await recordOf(h)).lastIssuedTo).toBe(buyer.address);
  });
});

describe("the head could not be named for another account's request", () => {
  it("a signed action by an account the read admits, behind the holder's pass, is a failed read and does not run", async () => {
    let ran = 0;
    const h = world({ actions: { levelUp: { description: "Level up", execute: () => ({ ok: ++ran }) } }, capability: { enabled: false } });
    const s = await boughtAndClaimed(h);
    h.chain.nodeAt(105n);
    // The head is named: the read is placed before the pass, and nothing runs.
    await expectReadFailed(await act(h, s.seller));
    expect(ran).toBe(0);
    // The head cannot be named: the read cannot be placed. Not a go-ahead.
    h.chain.blockNumber = async () => {
      throw new Error("rpc unavailable");
    };
    await expectReadFailed(await act(h, s.seller));
    expect(ran).toBe(0);
    const now = await recordOf(h);
    expect(now.lastIssuedTo).toBe(s.issued.lastIssuedTo);
    expect(now.serial).toBe(s.issued.serial);
  });
});
