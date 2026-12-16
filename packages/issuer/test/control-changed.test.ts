import { describe, expect, it } from "vitest";
import { errorFromResponse } from "@erc8426/client";
import { IssuerError, statusForIssuerError } from "@erc8426/issuer";

import { newSigner } from "./helpers.js";
import { ACCOUNT, CONTROL_CHANGED_WORDS, controlled, expectControlChanged } from "./control-world.js";

/// 0.9.0. A request on a capability URL whose read finds that the account's
///  control has changed is answered `control_changed`, 409: "A change of the
///  account's control was found on a request on a capability URL, and the
///  account is still entitled", to be retried "With the URLs the account's
///  next claim is served" (the standard's refusal table). Through 0.8.1 it was
///  403 `not_owner`, which says of an account that still holds the token that
///  it does not, and tells its holder that nothing will help.
///
///  The code is the issuer's own (`IssuerErrorCode`), with words for a
///  person. A read that is from an earlier state than the pass stays 503
///  `read_failed`, and an account that no longer holds stays 403.

describe.each(["erc721", "erc1155"] as const)("0.9.0: a capability URL whose read finds a change of control answers control_changed, 409 (%s)", (standard) => {
  /// Alice controls the account and claims at block 100. At block 110 the
  ///  account changes hands to Bob. The chain is at 112.
  async function changedHands() {
    const w = controlled({ standard });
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
    return { w, alice, bob, issued, links, download };
  }

  it("a link: 409 control_changed with words, nothing runs, and the pass is retired by that read", async () => {
    const { w, issued, links } = await changedHands();
    const ran = w.h.executed.length;
    const res = await w.h.post(links.feed!, {});
    await expectControlChanged(res);
    expect(w.h.executed.length).toBe(ran);
    const after = await w.record();
    expect(after.lastIssuedTo).toBeNull();
    expect(w.voided(issued.serial).length).toBeGreaterThan(0);
    // From then on the link is gone, for every new request.
    // A request that differs in a byte: the same bytes inside the repeat window get the 409 again (control-changed-repeat.test.ts).
    expect((await w.h.post(links.feed!, { attempt: "later" })).status).toBe(404);
  });

  it("the page a browser is shown says it in words, not as a code, and does not offer a retry", async () => {
    const { w, links } = await changedHands();
    const page = await w.h.post(links.feed!, { attempt: "1" }, { Accept: "text/html" });
    expect(page.status).toBe(409);
    expect(page.headers.get("Retry-After")).toBeNull();
    const html = await page.text();
    expect(html).toContain(CONTROL_CHANGED_WORDS);
    expect(html).not.toContain("control_changed");
    expect(html).not.toContain("not_owner");
  });

  it("a download, GET and HEAD: 409 control_changed, and the file is not served", async () => {
    for (const method of ["GET", "HEAD"] as const) {
      const { w, issued, download } = await changedHands();
      const res = await w.h.issuer.handler(new Request(`https://issuer.example${download}`, { method }));
      expect(res.status).toBe(409);
      if (method === "GET") await expectControlChanged(res);
      else expect(await res.text()).toBe("");
      expect((await w.record()).lastIssuedTo).toBeNull();
      expect(w.voided(issued.serial).length).toBeGreaterThan(0);
    }
  });

  it("the new controller's claim is a first claim and is served as one, before or after such a request", async () => {
    for (const tapFirst of [false, true]) {
      const { w, bob, issued, links } = await changedHands();
      if (tapFirst) await expectControlChanged(await w.h.post(links.feed!, {}));
      const claimed = await w.claimAs(bob);
      expect(claimed.res.status).toBe(200);
      const now = await w.record();
      expect(now.serial).not.toBe(issued.serial);
      expect(now.controller).toBe(bob.address);
      expect(w.voided(issued.serial).length).toBeGreaterThan(0);
      // A request that differs in a byte: the same bytes inside the repeat window get the 409 again (control-changed-repeat.test.ts).
      expect((await w.h.post(links.feed!, { attempt: "later" })).status).toBe(404);
      expect((await w.h.post((await w.links()).feed!, {})).status).toBe(200);
    }
  });

  it("twin: a read from an earlier state than the pass stays 503 read_failed, and takes nothing", async () => {
    const { w, bob } = await changedHands();
    expect((await w.claimAs(bob)).res.status).toBe(200);
    const bobs = await w.record();
    const links = await w.links();
    w.h.notified.length = 0;
    // A node at 105, where Alice still controls the account.
    w.chain.nodeAt(105n);
    const res = await w.h.post(links.feed!, {});
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("read_failed");
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect((await w.record()).serial).toBe(bobs.serial);
    expect(w.h.notified).toEqual([]);
    w.chain.nodeBehind(0n);
    expect((await w.h.post(links.feed!, { attempt: "2" })).status).toBe(200);
  });

  it("twin: an account that no longer holds is not_owner, 403, whoever controls it", async () => {
    const { w, links, download } = await changedHands();
    const other = newSigner();
    if (standard === "erc1155") w.chain.hold(111n, ACCOUNT, 0n);
    else w.chain.own(111n, other.address);
    for (const res of [await w.h.post(links.feed!, {}), await w.h.get(download)]) {
      // The first is refused by the read and retired by it; the second no
      // longer resolves.
      expect([403, 404]).toContain(res.status);
      expect(((await res.json()) as { error: string }).error).not.toBe("control_changed");
    }
  });

  it("twin: under the same controller the link acts and the file is served", async () => {
    const w = controlled({ standard });
    const alice = newSigner();
    w.handTo(alice.address, 95n);
    w.chain.mineTo(100n);
    const first = await w.claimAs(alice);
    w.chain.mineTo(112n);
    expect((await w.h.post((await w.links()).feed!, {})).status).toBe(200);
    expect((await w.h.get(new URL(first.body.formats.apple).pathname)).status).toBe(200);
  });
});

describe("0.9.0: control_changed is the issuer's own code", () => {
  it("has status 409 as an IssuerError, like relayer_has_authority, and is no code of the shared list in core", async () => {
    expect(statusForIssuerError("control_changed" as never)).toBe(409);
    expect(new IssuerError("control_changed" as never, "x").status).toBe(409);
    const core = await import("@erc8426/core");
    expect(core.isWalletPassErrorCode("control_changed")).toBe(false);
  });

  it("what @erc8426/client makes of it, unchanged: a refusal that is not retryable, the code kept verbatim in serverCode", () => {
    const body = { error: "control_changed", message: CONTROL_CHANGED_WORDS };
    const error = errorFromResponse(409, new Headers(), body);
    expect(error.status).toBe(409);
    expect(error.code).toBe("action_refused");
    expect(error.serverCode).toBe("control_changed");
    expect(error.retryable).toBe(false);
    expect(error.body).toEqual(body);
    expect(error.message).toBe("issuer refused the request (HTTP 409, control_changed)");
  });
});
