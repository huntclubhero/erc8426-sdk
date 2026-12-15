import { describe, expect, it } from "vitest";
import { isAddressEqual, type Address } from "viem";

import type { PassContext } from "@erc8426/core";
import { memoryRepeatStore } from "@erc8426/issuer";

import { buildHarness, fakeProviders, newSigner } from "./helpers.js";
import { ACCOUNT, CONTROL_CHANGED_WORDS, controlled, expectControlChanged } from "./control-world.js";

/// 0.9.0. The link whose read finds a change of control is answered
///  `control_changed` (409), and that read retires the link. A phone that
///  dropped the answer sends the same request again. The standard: "A Pass
///  Issuer SHOULD answer a repeat that is identical to a request it ...
///  completed within a short window, with that request's outcome", and the
///  one exception is a repeat whose fresh read "no longer finds entitled the
///  account the first request was authorized for". After a change of control
///  the account is still entitled.
///
///  Without more, the repeat met a link that no longer resolves and was told
///  `unknown_capability`, 404, where no retry helps. So the person who lost
///  the first answer was told the wrong thing.

/// Real time for a request that was started to reach the point where it waits.
const settle = () => new Promise<void>((r) => setTimeout(r, 50));

const REPEAT = { overrides: { repeat: { windowSeconds: 30 } } } as const;

/// Alice controls the account and claims; the account is handed to Bob.
async function handedOn(options: Parameters<typeof controlled>[0] = REPEAT) {
  const w = controlled(options);
  const [alice, bob] = [newSigner(), newSigner()];
  w.handTo(alice.address, 95n);
  expect((await w.claimAs(alice)).res.status).toBe(200);
  const link = (await w.links()).feed!;
  expect((await w.h.post(link, { attempt: "0" })).status).toBe(200);
  w.handTo(bob.address, 110n);
  return { w, alice, bob, link };
}

describe("the repeat of the request that retired its own link", () => {
  it("gets that request's answer inside the window: control_changed again, marked as a repeat, and nothing runs", async () => {
    const { w, link } = await handedOn();
    const ran = w.h.executed.length;
    const first = await w.h.post(link, { attempt: "1" });
    expect(first.headers.get("X-Wallet-Pass-Repeat")).toBeNull();
    await expectControlChanged(first);
    expect((await w.record()).lastIssuedTo).toBeNull();
    for (let resend = 0; resend < 2; resend++) {
      const again = await w.h.post(link, { attempt: "1" });
      expect(again.headers.get("X-Wallet-Pass-Repeat")).toBe("true");
      await expectControlChanged(again);
    }
    expect(w.h.executed.length).toBe(ran);
  });

  it("the page a person is shown says the same words on the repeat", async () => {
    const { w, link } = await handedOn();
    const first = await w.h.post(link, { attempt: "1" }, { Accept: "text/html" });
    expect(first.status).toBe(409);
    expect(await first.text()).toContain(CONTROL_CHANGED_WORDS);
    const again = await w.h.post(link, { attempt: "1" }, { Accept: "text/html" });
    expect(again.status).toBe(409);
    expect(await again.text()).toContain(CONTROL_CHANGED_WORDS);
  });

  it("a request that differs in any byte is a new request on a link that does not resolve: 404", async () => {
    const { w, link } = await handedOn();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    const other = await w.h.post(link, { attempt: "2" });
    expect(other.status).toBe(404);
    expect(((await other.json()) as { error: string }).error).toBe("unknown_capability");
  });

  it("after the window the repeat is a new request: 404", async () => {
    const { w, link } = await handedOn();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    w.h.clock.advance(31_000);
    expect((await w.h.post(link, { attempt: "1" })).status).toBe(404);
  });

  it("the fresh read comes first: once the account no longer holds the token, the repeat is a new request (404), never the recorded answer", async () => {
    const { w, link } = await handedOn();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    w.chain.own(120n, newSigner().address);
    expect((await w.h.post(link, { attempt: "1" })).status).toBe(404);
  });

  it("a link retired by another request leaves nothing behind: the new controller's claim, then the old link is 404 on every try", async () => {
    const { w, bob, link } = await handedOn();
    expect((await w.claimAs(bob)).res.status).toBe(200);
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await w.h.post(link, { attempt: "1" });
      expect(res.status).toBe(404);
      expect(res.headers.get("X-Wallet-Pass-Repeat")).toBeNull();
    }
  });

  it("with the repeat store off there is no record to answer from: 404, as before", async () => {
    const { w, link } = await handedOn({ overrides: { repeat: false } });
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    expect((await w.h.post(link, { attempt: "1" })).status).toBe(404);
  });

  it("a link that is not shaped like one reads no repeat store, and a long URL makes no long key", async () => {
    const keys: string[] = [];
    const store = {
      async get(key: string) {
        keys.push(key);
        return null;
      },
      async put() {},
    };
    const { w, link } = await handedOn({ overrides: { repeat: { windowSeconds: 30, store } } });
    keys.length = 0;
    expect((await w.h.post(`/wallet-pass/links/${"x".repeat(300)}?${"q".repeat(200)}`, { a: 1 })).status).toBe(404);
    expect(keys).toEqual([]);
    // A link of the right shape that resolves to nothing reads the store once, under a key of fixed length.
    const unknown = link.slice(0, -4) + (link.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect((await w.h.post(`${unknown}?${"q".repeat(500)}`, { a: 1 })).status).toBe(404);
    expect(keys.length).toBe(1);
    expect(keys[0]!.length).toBeLessThan(250);
  });

  it("a resend that lands while the request that retired the link is still sending its pushes gets that answer too", async () => {
    // The phone gives up on the first POST and sends it again while the
    // issuer is still telling Apple and Google that the old card is
    // superseded: the link is already retired, and the first answer is not
    // back yet.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let pushing!: () => void;
    const started = new Promise<void>((r) => (pushing = r));
    let holding = false;
    const providers = fakeProviders([]).map((provider) => ({
      ...provider,
      async notifyUpdate(ctx: PassContext) {
        if (holding) {
          pushing();
          await gate;
        }
        return provider.notifyUpdate!(ctx);
      },
    }));
    const w = controlled({ overrides: { repeat: { windowSeconds: 30 }, providers } });
    const [alice, bob] = [newSigner(), newSigner()];
    w.handTo(alice.address, 95n);
    expect((await w.claimAs(alice)).res.status).toBe(200);
    const link = (await w.links()).feed!;
    w.handTo(bob.address, 110n);
    holding = true;
    const first = w.h.post(link, { attempt: "1" });
    await started;
    // The resend waits for the first request: it is started, given time to
    // reach that wait, and only then are the pushes let through.
    const pending = w.h.post(link, { attempt: "1" });
    await settle();
    release();
    await expectControlChanged(await first);
    const resend = await pending;
    await expectControlChanged(resend);
    expect(resend.headers.get("X-Wallet-Pass-Repeat")).toBe("true");
  });

  it("a resend whose fresh read cannot be taken is a failed read to try again, never a link that is gone", async () => {
    const { w, link } = await handedOn();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    const owner = w.chain.ownerOf.bind(w.chain);
    w.chain.ownerOf = async () => {
      throw new Error("rpc unavailable");
    };
    const res = await w.h.post(link, { attempt: "1" });
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).not.toBeNull();
    expect(((await res.json()) as { error: string }).error).toBe("read_failed");
    w.chain.ownerOf = owner;
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
  });

  it("a change that cannot be placed retires nothing: the link still resolves, and its repeat is answered as any repeat is", async () => {
    const { w, link } = await handedOn({ ...REPEAT, head: false });
    const before = await w.record();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    expect((await w.record()).serial).toBe(before.serial);
    expect((await w.record()).lastIssuedTo).toBe(ACCOUNT);
    const again = await w.h.post(link, { attempt: "1" });
    expect(again.headers.get("X-Wallet-Pass-Repeat")).toBe("true");
    await expectControlChanged(again);
  });

  it("two instances share the repeat store: the twin of the first request, whose own read fails, takes nothing away from the phone's retry", async () => {
    const shared = memoryRepeatStore();
    const w = controlled({ overrides: { repeat: { windowSeconds: 30, store: shared } } });
    const [alice, bob] = [newSigner(), newSigner()];
    w.handTo(alice.address, 95n);
    expect((await w.claimAs(alice)).res.status).toBe(200);
    const link = (await w.links()).feed!;
    w.handTo(bob.address, 110n);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reach!: () => void;
    const reached = new Promise<void>((r) => (reach = r));
    // Instance 2 finds the change at the tag, and its read at the head fails.
    const readController = async (account: Address, at: { blockNumber?: bigint }) => {
      if (at.blockNumber === undefined) return isAddressEqual(account, ACCOUNT) ? bob.address : null;
      reach();
      await gate;
      throw new Error("rpc unavailable");
    };
    const other = buildHarness({ chain: w.chain, stores: w.h.issuer.stores, contractAccounts: { readController }, repeat: { windowSeconds: 30, store: shared } });
    const twin = other.post(link, { attempt: "1" });
    await reached;
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    expect((await w.record()).lastIssuedTo).toBeNull();
    release();
    expect((await twin).status).toBe(503);
    const retry = await w.h.post(link, { attempt: "1" });
    await expectControlChanged(retry);
    expect(retry.headers.get("X-Wallet-Pass-Repeat")).toBe("true");
  });

  it("two different requests in flight at once both find the change: the resend of the one that retired the link gets it again, the other's is 404", async () => {
    const { w, link } = await handedOn();
    const [a, b] = await Promise.all([w.h.post(link, { attempt: "1" }), w.h.post(link, { attempt: "2" })]);
    await expectControlChanged(a);
    await expectControlChanged(b);
    const statuses: number[] = [];
    for (const attempt of ["1", "2"]) statuses.push((await w.h.post(link, { attempt })).status);
    expect(statuses.sort()).toEqual([404, 409]);
  });

  /// The account claims again while the first request is still at its read
  ///  at the head. That read is held by the first `blockNumber` call made
  ///  inside `lookAgain`, the step that retires.
  async function claimedDuringTheRetiringRead(fails: boolean) {
    const { w, bob, link } = await handedOn();
    const blockNumber = w.chain.blockNumber.bind(w.chain);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reach!: () => void;
    const reached = new Promise<void>((r) => (reach = r));
    let armed = true;
    w.chain.blockNumber = async () => {
      if (armed && (new Error().stack ?? "").includes("lookAgain")) {
        armed = false;
        reach();
        await gate;
        if (fails) throw new Error("rpc unavailable");
      }
      return blockNumber();
    };
    const readsBefore = w.reads.length;
    const first = w.h.post(link, { attempt: "1" });
    await reached;
    // Held at the intended read: the control read was taken, and the pass is
    // still issued to the account (nothing retired yet).
    expect(w.reads.length).toBeGreaterThan(readsBefore);
    expect((await w.record()).lastIssuedTo).toBe(ACCOUNT);
    expect((await w.claimAs(bob)).res.status).toBe(200);
    return { w, link, first, release };
  }

  it("the account claims again while the first request's read at the head fails: a resend while it runs gets its answer (503), and after it, 404", async () => {
    const { w, link, first, release } = await claimedDuringTheRetiringRead(true);
    const during = w.h.post(link, { attempt: "1" });
    await settle();
    release();
    expect((await first).status).toBe(503);
    const waited = await during;
    expect(waited.status).toBe(503);
    expect(waited.headers.get("Retry-After")).not.toBeNull();
    expect((await w.h.post(link, { attempt: "1" })).status).toBe(404);
  });

  it("the account claims again while the first request is at its read at the head, and that request ends control_changed: its resend is 404, as when the claim comes after it", async () => {
    const { w, link, first, release } = await claimedDuringTheRetiringRead(false);
    release();
    await expectControlChanged(await first);
    const again = await w.h.post(link, { attempt: "1" });
    expect(again.status).toBe(404);
    expect(again.headers.get("X-Wallet-Pass-Repeat")).toBeNull();
  });

  it("a reader that names no head: the change retires nothing, the account claims again, and the resend is 404", async () => {
    const { w, bob, link } = await handedOn({ ...REPEAT, head: false });
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    expect((await w.claimAs(bob)).res.status).toBe(200);
    const again = await w.h.post(link, { attempt: "1" });
    expect(again.status).toBe(404);
    expect(again.headers.get("X-Wallet-Pass-Repeat")).toBeNull();
  });

  it("ERC-1155: the repeat gets the answer, and once the account's balance is gone it is 404", async () => {
    const { w, link } = await handedOn({ standard: "erc1155", ...REPEAT });
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    const again = await w.h.post(link, { attempt: "1" });
    await expectControlChanged(again);
    expect(again.headers.get("X-Wallet-Pass-Repeat")).toBe("true");
    w.chain.hold(120n, ACCOUNT, 0n);
    expect((await w.h.post(link, { attempt: "1" })).status).toBe(404);
  });

  it("a resend belongs to the retirement its request made: after the account claims again and control changes once more, the old resend is 404", async () => {
    const { w, bob, link } = await handedOn();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    expect((await w.claimAs(bob)).res.status).toBe(200);
    const bobs = (await w.links()).feed!;
    w.handTo(newSigner().address, 120n);
    await expectControlChanged(await w.h.post(bobs, { attempt: "1" }));
    expect((await w.record()).lastIssuedTo).toBeNull();
    const again = await w.h.post(link, { attempt: "1" });
    expect(again.status).toBe(404);
    expect(again.headers.get("X-Wallet-Pass-Repeat")).toBeNull();
  });

  it("a request that retired nothing leaves nothing: answered 503 on a stray read, then another request retires the link, and its resend is 404", async () => {
    const w = controlled(REPEAT);
    const [alice, bob] = [newSigner(), newSigner()];
    w.handTo(alice.address, 95n);
    expect((await w.claimAs(alice)).res.status).toBe(200);
    const link = (await w.links()).feed!;
    w.chain.mineTo(110n);
    // One read of control answered by a node in another state: the change it
    // shows is not borne out at the head, and nothing is retired.
    w.stray.times = 1;
    w.stray.as = bob.address;
    const first = await w.h.post(link, { attempt: "1" });
    expect(first.status).toBe(503);
    expect((await w.record()).lastIssuedTo).toBe(ACCOUNT);
    // Control does change now, and a different request retires the link.
    w.handTo(bob.address, 112n);
    await expectControlChanged(await w.h.post(link, { attempt: "2" }));
    const again = await w.h.post(link, { attempt: "1" });
    expect(again.status).toBe(404);
    expect(again.headers.get("X-Wallet-Pass-Repeat")).toBeNull();
  });

  it("after the account claims again, a sale and a buyback retire the pass once more: the old resend is 404", async () => {
    const { w, bob, link } = await handedOn();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    expect((await w.claimAs(bob)).res.status).toBe(200);
    expect((await w.h.post(link, { attempt: "1" })).status).toBe(404);
    const buyer = newSigner().address;
    w.chain.own(112n, buyer);
    expect(await w.h.issuer.onTransfer(w.id, ACCOUNT, buyer, 112n)).toBe(true);
    w.chain.own(114n, ACCOUNT);
    expect((await w.record()).lastIssuedTo).toBeNull();
    expect((await w.h.post(link, { attempt: "1" })).status).toBe(404);
  });

  it("a pass record that cannot be read for the resend is a failed read to try again", async () => {
    const { w, link } = await handedOn();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    const passes = w.h.issuer.stores.passes;
    const get = passes.get.bind(passes);
    let failing = true;
    passes.get = async (key: string) => {
      if (failing) throw new Error("store unavailable");
      return get(key);
    };
    const res = await w.h.post(link, { attempt: "1" });
    failing = false;
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).not.toBeNull();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
  });

  it("a retirement whose record is written but whose next step throws is still the answer: control_changed, and its retry gets it again", async () => {
    const { w, link } = await handedOn();
    const links = w.h.issuer.stores.links;
    const remove = links.delete.bind(links);
    let failOnce = true;
    links.delete = async (digests: string[]) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("store unavailable");
      }
      return remove(digests);
    };
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    expect((await w.record()).lastIssuedTo).toBeNull();
    const retry = await w.h.post(link, { attempt: "1" });
    await expectControlChanged(retry);
    expect(retry.headers.get("X-Wallet-Pass-Repeat")).toBe("true");
  });

  it("two requests of the same bytes in flight, one retiring and one not: the one that ends first does not hide the other from a resend", async () => {
    // The retiring request is held while it leaves its answer.
    const base = memoryRepeatStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reach!: () => void;
    const reached = new Promise<void>((r) => (reach = r));
    let holdKeep = true;
    const store = {
      get: (key: string) => base.get(key),
      async put(key: string, outcome: Parameters<typeof base.put>[1], ttl: number) {
        if (holdKeep && key.includes("link-retired")) {
          holdKeep = false;
          reach();
          await gate;
        }
        return base.put(key, outcome, ttl);
      },
    };
    const { w, link } = await handedOn({ overrides: { repeat: { windowSeconds: 30, store } } });
    // The first request is held at its read at the head, after its read of control.
    const blockNumber = w.chain.blockNumber.bind(w.chain);
    let releaseHead!: () => void;
    const headGate = new Promise<void>((r) => (releaseHead = r));
    let atHead!: () => void;
    const headReached = new Promise<void>((r) => (atHead = r));
    let armed = true;
    w.chain.blockNumber = async () => {
      if (armed && (new Error().stack ?? "").includes("lookAgain")) {
        armed = false;
        atHead();
        await headGate;
      }
      return blockNumber();
    };
    const first = w.h.post(link, { attempt: "1" });
    await headReached;
    // Its twin, the same bytes, whose read of control is answered by a node in
    // another state: it is a request of its own, and queues behind the first.
    w.stray.times = 1;
    w.stray.as = newSigner().address;
    const twin = w.h.post(link, { attempt: "1" });
    await settle();
    releaseHead();
    await reached;
    // The twin retires nothing and ends while the first is still leaving its answer.
    await expectControlChanged(await twin);
    const resend = w.h.post(link, { attempt: "1" });
    await settle();
    release();
    await expectControlChanged(await first);
    const answered = await resend;
    await expectControlChanged(answered);
    expect(answered.headers.get("X-Wallet-Pass-Repeat")).toBe("true");
  });

  it("a repeat store that cannot be read for the resend is a failed read to try again, never a link that is gone", async () => {
    const base = memoryRepeatStore();
    let failing = false;
    const store = {
      get: async (key: string) => {
        if (failing && key.includes("link-retired")) throw new Error("store unavailable");
        return base.get(key);
      },
      put: (key: string, outcome: Parameters<typeof base.put>[1], ttl: number) => base.put(key, outcome, ttl),
    };
    const { w, link } = await handedOn({ overrides: { repeat: { windowSeconds: 30, store } } });
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    failing = true;
    const during = await w.h.post(link, { attempt: "1" });
    failing = false;
    expect(during.status).toBe(503);
    expect(during.headers.get("Retry-After")).not.toBeNull();
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
  });
});
