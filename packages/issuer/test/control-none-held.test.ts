import { describe, expect, it } from "vitest";
import { memoryStores } from "@erc8426/issuer";

import { newSigner } from "./helpers.js";
import { controlled, expectControlChanged } from "./control-world.js";

/// 0.9.0. A pass that was served before the reader of control was switched
///  on holds no read of control. The standard: "It compares each read it
///  takes with the read it holds, and where it holds none for an account it
///  compares nothing until after that account's next claim."
///
///  Through 0.8.1 such a pass, where its account turned out to have a
///  controller, was refused on its next use and retired, once: a holder whose
///  account had not changed hands at all lost the card to the upgrade.

describe.each(["erc721", "erc1155"] as const)("0.9.0: a pass that holds no read of control is compared with nothing until its account's next claim (%s)", (standard) => {
  /// Alice controls the account and claims while the issuer has no reader.
  ///  Then the reader is switched on, over the same store.
  async function switchedOn() {
    const stores = memoryStores();
    const before = controlled({ standard, stores, reader: false });
    const alice = newSigner();
    before.handTo(alice.address, 95n);
    before.chain.mineTo(100n);
    const first = await before.claimAs(alice);
    expect(first.res.status).toBe(200);
    const issued = await before.record();
    expect(issued.controller).toBeUndefined();
    expect(issued.issuedAtBlock).toBe("100");
    const links = await before.links();
    const download = new URL(first.body.formats.apple).pathname;
    const w = controlled({ standard, stores });
    w.handTo(alice.address, 95n);
    w.chain.mineTo(112n);
    return { w, alice, issued, links, download };
  }

  it("its next uses are not refused and it is not retired: the link acts and the file is served", async () => {
    const { w, issued, links, download } = await switchedOn();
    const ran = w.h.executed.length;
    for (let use = 0; use < 3; use++) {
      expect((await w.h.post(links.feed!, { attempt: String(use) })).status, `link, use ${use}`).toBe(200);
      expect((await w.h.get(download)).status, `download, use ${use}`).toBe(200);
    }
    expect(w.h.executed.length).toBe(ran + 3);
    const now = await w.record();
    expect(now.serial).toBe(issued.serial);
    expect(now.lastIssuedTo).toBe(issued.lastIssuedTo);
    expect(w.h.notified.filter((n) => n.ctx.content.voided === true)).toEqual([]);
  });

  it("a pass update and a holdings check retire nothing", async () => {
    const { w, issued } = await switchedOn();
    const summary = await w.h.issuer.onPassUpdate(w.id);
    expect(summary.rotated).toEqual([]);
    if (standard === "erc1155") expect((await w.h.issuer.checkHoldings(w.id)).retired).toEqual([]);
    const now = await w.record();
    expect(now.serial).toBe(issued.serial);
    expect(now.lastIssuedTo).toBe(issued.lastIssuedTo);
    expect(w.h.notified.filter((n) => n.ctx.content.voided === true)).toEqual([]);
  });

  it("the same where control changed hands before anything was held: nothing can tell, so nothing is refused until the next claim", async () => {
    const { w, links } = await switchedOn();
    w.handTo(newSigner().address, 110n);
    expect((await w.h.post(links.feed!, {})).status).toBe(200);
    expect((await w.record()).controller).toBeUndefined();
  });

  it("after its account's next claim the read is held, and a change of control from then on is found", async () => {
    const { w, alice, links } = await switchedOn();
    expect((await w.h.post(links.feed!, {})).status).toBe(200);
    // The account's next claim: the read of control is held from here on.
    expect((await w.claimAs(alice)).res.status).toBe(200);
    const held = await w.record();
    expect(held.controller).toBe(alice.address);
    const now = await w.links();
    expect((await w.h.post(now.feed!, {})).status).toBe(200);
    // Block 120: the account changes hands.
    w.handTo(newSigner().address, 120n);
    w.h.notified.length = 0;
    await expectControlChanged(await w.h.post(now.feed!, { attempt: "2" }));
    expect((await w.record()).lastIssuedTo).toBeNull();
    expect(w.voided(held.serial).length).toBeGreaterThan(0);
  });
});
