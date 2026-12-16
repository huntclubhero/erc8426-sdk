import { describe, expect, it } from "vitest";
import type { PassRecord } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, claim, newSigner, proof, signChallenge } from "./helpers.js";
import { ID, acquire, act, expectNotOwner, expectReadFailed, holdNextRead, linksOf, recordOf, rotation, world } from "./older-reads-world.js";

/// 0.9.0, the third of four files. Gated acquisition: "Where it can tell
///  that the read is older than that one, it SHOULD answer the request as
///  `read_failed` and not as `not_owner`". `not_owner` says do not retry,
///  and the account a read from before the block held refuses may have
///  become entitled since.
///
///  Through 0.8.1 the issuer could tell and answered 403 all the same, in
///  four places: a claim or a rotation request refused at a dated block
///  before the block of the pass (the block was dropped with the refusal),
///  and a link, a download and the holder's own signed action whose read at
///  the tag said "not entitled" while the head named for the loss was before
///  the pass. Nothing was taken from anybody in any of them, and nothing is
///  now. Each test of the first group failed on 0.8.1.

/// The holder receives the token at block 110 and claims there.
async function held() {
  const h = world();
  const before = newSigner();
  const holder = newSigner();
  h.chain.own(100n, before.address);
  h.chain.own(110n, holder.address);
  const first = await acquire(h, holder);
  expect(first.res.status).toBe(200);
  const issued = await recordOf(h);
  expect(issued.issuedAtBlock).toBe("110");
  const links = await linksOf(h);
  const download = new URL(first.body.formats.apple).pathname;
  h.notified.length = 0;
  /// Nothing was taken, and at the head everything answers.
  const untouched = async () => {
    const now = await recordOf(h);
    expect(now.serial).toBe(issued.serial);
    expect(now.lastIssuedTo).toBe(holder.address);
    expect(h.notified).toEqual([]);
    h.chain.nodeBehind(0n);
    expect((await h.post(links.feed!, {})).status).toBe(200);
    expect((await h.get(download)).status).toBe(200);
  };
  return { h, before, holder, issued, links, download, untouched };
}

describe("0.9.0: a refusal on a read from before the block held is a failed read, never not_owner (ERC-721)", () => {
  it("the holder's own claim, answered by a node behind the block its pass is dated with", async () => {
    const { h, holder, untouched } = await held();
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, holder)).res);
    await untouched();
  });

  it("the holder's own rotation request", async () => {
    const { h, holder, untouched } = await held();
    h.chain.nodeAt(105n);
    await expectReadFailed(await rotation(h, holder));
    await untouched();
  });

  it("the holder's own signed action", async () => {
    const { h, holder, untouched } = await held();
    const ran = h.executed.length;
    h.chain.nodeAt(105n);
    await expectReadFailed(await act(h, holder));
    expect(h.executed.length).toBe(ran);
    await untouched();
  });

  it("the holder's link, as JSON and as the page a browser is shown", async () => {
    const { h, links, untouched } = await held();
    const ran = h.executed.length;
    h.chain.nodeAt(105n);
    await expectReadFailed(await h.post(links.feed!, {}));
    const page = await h.post(links.feed!, { attempt: "2" }, { Accept: "text/html" });
    expect(page.status).toBe(503);
    expect(page.headers.get("Retry-After")).toBeTruthy();
    expect(h.executed.length).toBe(ran);
    await untouched();
  });

  it("the holder's download, GET and HEAD", async () => {
    const { h, download, untouched } = await held();
    h.chain.nodeAt(105n);
    await expectReadFailed(await h.get(download));
    const head = await h.issuer.handler(new Request(`https://issuer.example${download}`, { method: "HEAD" }));
    expect(head.status).toBe(503);
    expect(head.headers.get("Retry-After")).toBeTruthy();
    await untouched();
  });

  it("a download whose read waited while its holder claimed again: the head named for the loss is before the date the pass has by then", async () => {
    const h = world();
    const holder = newSigner();
    const other = newSigner();
    h.chain.own(100n, holder.address);
    const first = await acquire(h, holder);
    expect(first.res.status).toBe(200);
    const download = new URL(first.body.formats.apple).pathname;
    const issued = await recordOf(h);
    // Out at 103 and back at 108, seen by nobody.
    h.chain.own(103n, other.address);
    h.chain.own(108n, holder.address);
    h.chain.mineTo(110n);
    // A download through a node at 105, whose read is slow to come back.
    h.chain.nodeAt(105n);
    const held = holdNextRead(h.chain, "ownerOf");
    const get = h.get(download);
    await held.reached;
    // Meanwhile the holder claims again at the head: the pass is dated 110.
    h.chain.nodeBehind(0n);
    expect((await acquire(h, holder)).res.status).toBe(200);
    expect((await recordOf(h)).heldAtBlock).toBe("110");
    h.notified.length = 0;
    // The download's later reads are answered by the node at 105 too.
    h.chain.nodeAt(105n);
    held.release();
    await expectReadFailed(await get);
    const now = await recordOf(h);
    expect(now.serial).toBe(issued.serial);
    expect(now.lastIssuedTo).toBe(holder.address);
    expect(h.notified).toEqual([]);
  });

  it("a refusal that waits on a read while the holder claims again, past the block the refusal was read at, is a failed read", async () => {
    const h = world();
    const holder = newSigner();
    const stranger = newSigner();
    h.chain.own(100n, holder.address);
    expect((await acquire(h, holder)).res.status).toBe(200);
    const issued = await recordOf(h);
    h.chain.mineTo(110n);
    // The stranger's claim is read through a node at 105, after the block
    // the pass is dated with (100). The read of the holder's entitlement
    // that it brings about (the second read at the tag) is slow.
    h.chain.nodeAt(105n);
    const held = holdNextRead(h.chain, "ownerOf", "tag", 1);
    const refused = acquire(h, stranger);
    await held.reached;
    // Meanwhile the holder claims again at the head: the pass is dated 110,
    // and the stranger's read at 105 is from before that.
    h.chain.nodeBehind(0n);
    expect((await acquire(h, holder)).res.status).toBe(200);
    expect((await recordOf(h)).heldAtBlock).toBe("110");
    h.chain.nodeAt(105n);
    held.release();
    await expectReadFailed((await refused).res);
    expect((await recordOf(h)).serial).toBe(issued.serial);
    expect((await recordOf(h)).lastIssuedTo).toBe(holder.address);
  });

  it("an account that bought since, refused by a node that has not seen it buy", async () => {
    const { h, holder, issued } = await held();
    const next = newSigner();
    h.chain.own(120n, next.address);
    // The node is at 105: before the holder's pass, and before the sale to
    // `next`. The refusal is no verdict on `next`, which owns now.
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, next)).res);
    await expectReadFailed(await act(h, next));
    await expectReadFailed(await rotation(h, next));
    expect((await recordOf(h)).serial).toBe(issued.serial);
    expect((await recordOf(h)).lastIssuedTo).toBe(holder.address);
    // At the head it is served.
    h.chain.nodeBehind(0n);
    expect((await acquire(h, next)).res.status).toBe(200);
    expect((await recordOf(h)).lastIssuedTo).toBe(next.address);
  });
});

describe("0.9.0: a refusal on a read from before the block held (ERC-1155)", () => {
  async function held1155(signedOnly: boolean) {
    const h = world({
      standard: "erc1155",
      ...(signedOnly ? { actions: { levelUp: { description: "Level up", execute: () => ({ ok: true }) } }, capability: { enabled: false } } : {}),
    });
    const holder = newSigner();
    h.chain.hold(110n, holder.address, 1n);
    const first = await acquire(h, holder, ID);
    expect(first.res.status).toBe(200);
    const issued = await recordOf(h, holder.address);
    expect(issued.issuedAtBlock).toBe("110");
    h.notified.length = 0;
    return { h, holder, issued, download: new URL(first.body.formats.apple).pathname };
  }

  it.each([false, true])("the holder's claim, signed action and download through a node behind its pass (passes that go dark: %s)", async (signedOnly) => {
    const { h, holder, issued, download } = await held1155(signedOnly);
    h.chain.nodeAt(105n);
    await expectReadFailed((await acquire(h, holder, ID)).res);
    await expectReadFailed(await act(h, holder, "levelUp", ID));
    await expectReadFailed(await h.get(download));
    const now = await recordOf(h, holder.address);
    expect(now.serial).toBe(issued.serial);
    expect(now.lastIssuedTo).toBe(holder.address);
    expect(now.dark).toBeUndefined();
    expect(h.notified).toEqual([]);
    h.chain.nodeBehind(0n);
    expect((await h.get(download)).status).toBe(200);
  });
});

describe("0.9.0: where a refusal is still not_owner", () => {
  it("a refusal on a read at or after the block held: a stranger at the head, and the seller's own link after the sale", async () => {
    const { h, holder, issued, links } = await held();
    const stranger = newSigner();
    h.chain.mineTo(115n);
    await expectNotOwner((await acquire(h, stranger)).res);
    await expectNotOwner(await act(h, stranger));
    await expectNotOwner(await rotation(h, stranger));
    expect((await recordOf(h)).serial).toBe(issued.serial);
    // The holder sells at 120. Its link is refused as what it is, and the
    // read that refuses retires it.
    h.chain.own(120n, stranger.address);
    await expectNotOwner(await h.post(links.feed!, {}));
    expect((await recordOf(h)).lastIssuedTo).toBeNull();
    await expectNotOwner((await acquire(h, holder)).res);
  });

  it("a current read still retires: the seller's own refused claim, signed action, rotation request and download at the head", async () => {
    for (const request of ["claim", "action", "rotation", "download"] as const) {
      const { h, holder, download } = await held();
      h.chain.own(120n, newSigner().address);
      const res =
        request === "claim" ? (await acquire(h, holder)).res : request === "action" ? await act(h, holder) : request === "rotation" ? await rotation(h, holder) : await h.get(download);
      await expectNotOwner(res);
      expect((await recordOf(h)).lastIssuedTo, request).toBeNull();
    }
  });

  it("a pass with no block: nothing can be compared, so the refusal is not_owner and nothing is taken, as before", async () => {
    const { h, holder, issued, links, download } = await held();
    // As a version that did not date passes left it.
    const stored: PassRecord = await recordOf(h);
    delete stored.issuedAtBlock;
    delete stored.heldAtBlock;
    delete stored.datedByRead;
    await h.issuer.stores.passes.put(stored);
    h.chain.nodeAt(105n);
    await expectNotOwner(await h.post(links.feed!, {}));
    await expectNotOwner(await h.get(download));
    await expectNotOwner(await act(h, holder));
    await expectNotOwner((await acquire(h, holder)).res);
    const now = await recordOf(h);
    expect(now.serial).toBe(issued.serial);
    expect(now.lastIssuedTo).toBe(holder.address);
  });

  it("a reader that names no head: nothing can be compared, so the refusal is not_owner, as before", async () => {
    const h = buildHarness();
    const holder = newSigner();
    const other = newSigner();
    h.chain.setOwner(TOKEN_ID, holder.address);
    const first = await claim(h, holder);
    expect(first.res.status).toBe(200);
    const link = new URL((await h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    expect(h.chain instanceof FakeChain && !("blockNumber" in h.chain)).toBe(true);
    // A stranger is refused, and the holder is not touched by it.
    expect((await claim(h, other)).res.status).toBe(403);
    expect((await h.post(`/wallet-pass/${TOKEN_ID}/actions/levelUp`, {}, proof(await signChallenge(h, other, TOKEN_ID, "levelUp")))).status).toBe(403);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.lastIssuedTo).toBe(holder.address);
    // The token is sold: the seller's link is refused 403 and retired (the
    // second read is all there is).
    h.chain.setOwner(TOKEN_ID, other.address);
    expect((await h.post(link, {})).status).toBe(403);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.lastIssuedTo).toBeNull();
  });
});
