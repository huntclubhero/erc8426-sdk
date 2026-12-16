import { describe, expect, it } from "vitest";

import { newSigner } from "./helpers.js";
import { acquire, expectNotOwner, expectReadFailed, holdNextRead, recordOf, rotation, world, type World } from "./older-reads-world.js";

/// 0.9.0. A refused request whose own observation retires the pass: the read
///  at the head that bears the loss out finds an account entitled in the
///  holder's place, and keeps that block. Where the account found there is
///  the very account the request refused, the refusal was read at an earlier
///  state than one the issuer now holds, and it is 503 `read_failed`, as it
///  is where an earlier request kept that block. Any other refused account
///  stays 403: its refusal is borne out by a read taken after it, and the two
///  reads of one request often straddle a block with neither node behind.
///
///  The holder's pass is dated 110 and the token is sold at 120. The
///  request's own reads are answered by a node at 115, and the reads its
///  observation takes by one that has the sale.
async function sold() {
  const h = world();
  const before = newSigner();
  const holder = newSigner();
  const buyer = newSigner();
  h.chain.own(100n, before.address);
  h.chain.own(110n, holder.address);
  expect((await acquire(h, holder)).res.status).toBe(200);
  expect((await recordOf(h)).issuedAtBlock).toBe("110");
  h.chain.own(120n, buyer.address);
  h.chain.nodeAt(115n);
  return { h, holder, buyer };
}

/// Hold the request's read at the tag, let the nodes reach `top` (the newest
///  block), then hand the read back.
async function caughtUpMidway(h: World, send: () => Promise<Response>, top?: bigint): Promise<Response> {
  const held = holdNextRead(h.chain, "ownerOf", "tag");
  const pending = send();
  await held.reached;
  if (top !== undefined) h.chain.mineTo(top);
  h.chain.nodeBehind(0n);
  held.release();
  return pending;
}

describe("0.9.0: a refusal whose own observation retires the pass", () => {
  it("the buyer's claim, refused by a node behind the sale, is 503 read_failed, and its next claim is served", async () => {
    const { h, buyer } = await sold();
    const res = await caughtUpMidway(h, async () => (await acquire(h, buyer)).res);
    const now = await recordOf(h);
    expect(now.lastIssuedTo).toBeNull();
    expect(now.lost).toEqual({ block: "120", found: buyer.address, generation: now.generation });
    await expectReadFailed(res);
    expect((await acquire(h, buyer)).res.status).toBe(200);
  });

  it("the same for the buyer's rotation request", async () => {
    const { h, buyer } = await sold();
    const res = await caughtUpMidway(h, () => rotation(h, buyer));
    const now = await recordOf(h);
    expect(now.lastIssuedTo).toBeNull();
    expect(now.lost).toEqual({ block: "120", found: buyer.address, generation: now.generation });
    await expectReadFailed(res);
    expect((await acquire(h, buyer)).res.status).toBe(200);
  });

  it("a third account refused the same way stays 403: the account found at 120 is the buyer", async () => {
    const { h, buyer } = await sold();
    const res = await caughtUpMidway(h, async () => (await acquire(h, newSigner())).res);
    const now = await recordOf(h);
    expect(now.lost).toEqual({ block: "120", found: buyer.address, generation: now.generation });
    await expectNotOwner(res);
  });

  it("the seller's own claim, read at 121 and borne out at 122, stays 403", async () => {
    const { h, holder, buyer } = await sold();
    h.chain.mineTo(121n);
    h.chain.nodeAt(121n);
    const res = await caughtUpMidway(h, async () => (await acquire(h, holder)).res, 122n);
    const now = await recordOf(h);
    expect(now.lost).toEqual({ block: "122", found: buyer.address, generation: now.generation });
    await expectNotOwner(res);
  });
});
