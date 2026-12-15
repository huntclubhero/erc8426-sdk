import { describe, expect, it } from "vitest";
import { memoryStores, type PassRecord } from "@erc8426/issuer";

import { newSigner } from "./helpers.js";
import { controlled, expectControlChanged } from "./control-world.js";

/// 0.9.0. A read of control that cannot be placed before or after the read
///  the issuer holds retires nothing. The standard: "Where the Pass Issuer
///  holds no block for the read it holds, or knows none for the read it
///  takes, it cannot place the one before or after the other: there a
///  claim's read that finds a loss is acted on all the same, and a request
///  on a capability URL whose read finds a loss SHOULD be refused as
///  `control_changed`, with nothing retired on that read: the account's next
///  claim acts on the loss where its own read finds it."
///
///  Through 0.8.1 a reader that names no head (a `blockTag` of "safe" or
///  "finalized", a ChainReader with no `blockNumber`) retired the pass after
///  asking a second time. A node that lags answers the second time as it did
///  the first, so that took the new controller's pass on a read from before
///  its claim.

describe.each(["erc721", "erc1155"] as const)("0.9.0: a read of control that cannot be placed retires nothing (%s)", (standard) => {
  /// Alice controls the account and claims; then it changes hands to Bob.
  ///  `head`: whether the reader names its head.
  async function changedHands(head: boolean, stores = memoryStores()) {
    const w = controlled({ standard, head, stores });
    const alice = newSigner();
    const bob = newSigner();
    w.handTo(alice.address, 95n);
    w.chain.mineTo(100n);
    const first = await w.claimAs(alice);
    expect(first.res.status).toBe(200);
    const issued = await w.record();
    expect(issued.controller).toBe(alice.address);
    const links = await w.links();
    const download = new URL(first.body.formats.apple).pathname;
    w.handTo(bob.address, 110n);
    w.chain.mineTo(112n);
    w.h.notified.length = 0;
    return { w, alice, bob, issued, links, download, stores };
  }
  const untouched = async (w: Awaited<ReturnType<typeof changedHands>>["w"], issued: PassRecord) => {
    const now = await w.record();
    expect(now.serial).toBe(issued.serial);
    expect(now.generation).toBe(issued.generation);
    expect(now.lastIssuedTo).toBe(issued.lastIssuedTo);
    expect(w.h.notified).toEqual([]);
  };

  it("a reader that names no head: the link and the download are refused control_changed on every use, nothing runs, and the pass is not retired", async () => {
    const { w, issued, links, download } = await changedHands(false);
    expect(issued.issuedAtBlock).toBeUndefined();
    const ran = w.h.executed.length;
    for (let use = 0; use < 3; use++) {
      await expectControlChanged(await w.h.post(links.feed!, { attempt: String(use) }));
      await expectControlChanged(await w.h.get(download));
    }
    expect(w.h.executed.length).toBe(ran);
    await untouched(w, issued);
  });

  it("a reader that names no head: a pass update and a holdings check retire nothing either, and push nothing to the card", async () => {
    const { w, issued } = await changedHands(false);
    const summary = await w.h.issuer.onPassUpdate(w.id);
    expect(summary.rotated).toEqual([]);
    expect(summary.burned).toEqual([]);
    if (standard === "erc1155") {
      const holdings = await w.h.issuer.checkHoldings(w.id);
      expect(holdings.retired).toEqual([]);
      expect(holdings.dark).toEqual([]);
    }
    await untouched(w, issued);
  });

  it("a reader that names no head: the account's next claim acts on the loss, as a first claim", async () => {
    const { w, bob, issued, links } = await changedHands(false);
    await expectControlChanged(await w.h.post(links.feed!, {}));
    const claimed = await w.claimAs(bob);
    expect(claimed.res.status).toBe(200);
    const now = await w.record();
    expect(now.serial).not.toBe(issued.serial);
    expect(now.controller).toBe(bob.address);
    expect(w.voided(issued.serial).length).toBeGreaterThan(0);
    expect((await w.h.post(links.feed!, {})).status).toBe(404);
    expect((await w.h.post((await w.links()).feed!, {})).status).toBe(200);
  });

  it("a reader that names its head, and a pass that holds no block: refused control_changed on every use, and not retired", async () => {
    // Served through a reader that named no head, so the control is held
    // with no block. Then the issuer runs with one that names its head.
    const stores = memoryStores();
    const { issued, links, download } = await changedHands(false, stores);
    const later = controlled({ standard, head: true, stores });
    later.handTo(newSigner().address, 110n);
    later.chain.mineTo(500n);
    const ran = later.h.executed.length;
    for (let use = 0; use < 3; use++) {
      await expectControlChanged(await later.h.post(links.feed!, { attempt: String(use) }));
      await expectControlChanged(await later.h.get(download));
    }
    expect(later.h.executed.length).toBe(ran);
    const now = await later.record();
    expect(now.serial).toBe(issued.serial);
    expect(now.lastIssuedTo).toBe(issued.lastIssuedTo);
    expect(later.h.notified).toEqual([]);
  });

  it("a reader that names no head is still asked a second time: where that read finds no change, the first was a stray answer, and the request is a failed read and no refusal", async () => {
    const w = controlled({ standard, head: false });
    const alice = newSigner();
    w.handTo(alice.address, 95n);
    w.chain.mineTo(100n);
    const first = await w.claimAs(alice);
    expect(first.res.status).toBe(200);
    const issued = await w.record();
    const links = await w.links();
    w.chain.mineTo(112n);
    w.h.notified.length = 0;
    const ran = w.h.executed.length;
    // One read is answered by a node that names another controller.
    w.stray.as = newSigner().address;
    w.stray.times = 1;
    w.reads.length = 0;
    const res = await w.h.post(links.feed!, {});
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("read_failed");
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(w.reads.length).toBe(2);
    expect(w.h.executed.length).toBe(ran);
    await untouched(w, issued);
    // The next tap, answered as the chain is, acts.
    expect((await w.h.post(links.feed!, { attempt: "2" })).status).toBe(200);
  });

  it("twin: where both reads have a block and the read is at or after the one held, the loss is acted on", async () => {
    const { w, issued, links } = await changedHands(true);
    expect(issued.issuedAtBlock).toBe("100");
    await expectControlChanged(await w.h.post(links.feed!, {}));
    expect((await w.record()).lastIssuedTo).toBeNull();
    expect(w.voided(issued.serial).length).toBeGreaterThan(0);
  });

  it("twin: a reader that names no head, under the same controller: the link acts and the file is served", async () => {
    const w = controlled({ standard, head: false });
    const alice = newSigner();
    w.handTo(alice.address, 95n);
    w.chain.mineTo(100n);
    const first = await w.claimAs(alice);
    expect(first.res.status).toBe(200);
    w.chain.mineTo(112n);
    expect((await w.h.post((await w.links()).feed!, {})).status).toBe(200);
    expect((await w.h.get(new URL(first.body.formats.apple).pathname)).status).toBe(200);
  });
});
