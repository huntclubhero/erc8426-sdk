import { describe, expect, it } from "vitest";
import { getAddress, isAddressEqual, recoverMessageAddress, type Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { MAX_OWNERS_FOLLOWED, contractAccountController, erc6551Controller, type Erc6551ControllerOptions, type SignatureVerifier } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, newSigner, proof } from "./helpers.js";
import { CONTROL_CHANGED_WORDS, expectControlChanged } from "./control-world.js";

/// 0.9.0. The standard, on the read of control: "for a token-bound account
///  its controller ... Where the holder of that token is itself a token-bound
///  account or an account that lists its owners, the Pass Issuer SHOULD read
///  who controls that holder in turn, to a depth it bounds. ... Where it does
///  not read who controls one of these, the point on a controller that is not
///  read applies."
///
///  Through 0.8.1 `erc6551Controller` followed token bound accounts up to the
///  account at the top and answered its address. Where that account was a
///  Safe (the token the account is bound to sits in a Safe), an owner who
///  left the Safe was not found: the address had not changed.

const TBA = getAddress("0x00000000000000000000000000000000000000b1");
const INNER = getAddress("0x00000000000000000000000000000000000000b2");
const PARENT = getAddress("0x00000000000000000000000000000000000000a1");
const GRAND = getAddress("0x00000000000000000000000000000000000000a2");
const SAFE = getAddress("0x00000000000000000000000000000000000005af");
const OTHER_SAFE = getAddress("0x00000000000000000000000000000000000005b0");

/// The contracts a reader of control asks, as a client with `readContract`:
///  token bound accounts by the token each names, the owner of each such
///  token, and Safes by their owners and threshold. Everything else answers
///  as an account that is none of these.
function contracts() {
  const bound = new Map<string, readonly [bigint, Address, bigint]>();
  const holders = new Map<string, Address>();
  const safes = new Map<string, { owners: Address[]; threshold: bigint }>();
  const calls: { address: Address; functionName: string }[] = [];
  const key = (a: Address) => a.toLowerCase();
  const client = {
    chain: { id: 1 },
    readContract: async (p: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      calls.push({ address: getAddress(p.address), functionName: p.functionName });
      if (p.functionName === "token") return bound.get(key(p.address)) ?? null;
      if (p.functionName === "ownerOf") return holders.get(`${key(p.address)}:${String(p.args?.[0])}`) ?? "0x0000000000000000000000000000000000000000";
      const safe = safes.get(key(p.address));
      if (p.functionName === "getOwners") return safe ? safe.owners : null;
      if (p.functionName === "getThreshold") return safe ? safe.threshold : null;
      return null;
    },
  };
  return {
    client,
    calls,
    /// `account` is bound to token 1 of `collection`, which `holder` holds.
    bind(account: Address, collection: Address, holder: Address) {
      bound.set(key(account), [1n, collection, 1n]);
      holders.set(`${key(collection)}:1`, holder);
    },
    safe(address: Address, owners: Address[], threshold = 1n) {
      safes.set(key(address), { owners, threshold });
    },
    ownersOfSafe: (address: Address) => safes.get(key(address))!.owners,
  };
}

describe("0.9.0: erc6551Controller reads who controls the holder of the bound token in turn", () => {
  it("the bound token sits in a Safe: the answer names the Safe and its owners with their threshold", async () => {
    const c = contracts();
    const [alice, bob] = [newSigner().address, newSigner().address];
    c.bind(TBA, PARENT, SAFE);
    c.safe(SAFE, [alice, bob], 2n);
    expect(await erc6551Controller(c.client)(TBA, {})).toEqual({ controller: SAFE, owners: { list: [alice, bob], threshold: 2 } });
  });

  it("an account bound to a token that another token bound account holds, whose own token sits in a Safe: followed to the Safe, and its owners read", async () => {
    const c = contracts();
    const alice = newSigner().address;
    c.bind(TBA, PARENT, INNER);
    c.bind(INNER, GRAND, SAFE);
    c.safe(SAFE, [alice]);
    expect(await erc6551Controller(c.client)(TBA, {})).toEqual({ controller: SAFE, owners: { list: [alice], threshold: 1 } });
  });

  it("a holder that lists more owners than are followed is not read: the answer says so, and every claim is then a first claim", async () => {
    const c = contracts();
    c.bind(TBA, PARENT, SAFE);
    c.safe(SAFE, Array.from({ length: MAX_OWNERS_FOLLOWED + 1 }, () => newSigner().address));
    expect(await erc6551Controller(c.client)(TBA, {})).toEqual({ controller: SAFE, followed: false });
  });

  it("an owner of that Safe that is itself a Safe or a token bound account is not read: at a claim the answer says so", async () => {
    for (const kind of ["safe", "bound"] as const) {
      const c = contracts();
      const alice = newSigner().address;
      const inner = kind === "safe" ? OTHER_SAFE : INNER;
      if (kind === "safe") c.safe(OTHER_SAFE, [newSigner().address]);
      else c.bind(INNER, GRAND, newSigner().address);
      c.bind(TBA, PARENT, SAFE);
      c.safe(SAFE, [alice, inner]);
      const owners = { list: [alice, inner], threshold: 1 };
      expect(await erc6551Controller(c.client)(TBA, { claim: true }), kind).toEqual({ controller: SAFE, owners, followed: false });
      // Between claims the list is compared as it is.
      expect(await erc6551Controller(c.client)(TBA, {}), kind).toEqual({ controller: SAFE, owners });
    }
  });

  it("twin: a plain account at the top is answered as before, by its address; it costs the one read that asks it for owners", async () => {
    const c = contracts();
    const owner = newSigner().address;
    c.bind(TBA, PARENT, owner);
    expect(await erc6551Controller(c.client)(TBA, {})).toBe(owner);
    expect(c.calls.map((call) => call.functionName)).toEqual(["token", "ownerOf", "token", "getOwners"]);
  });

  it("twin: an account that is bound to nothing is not asked for owners, also where it is a Safe: this reader follows token bound accounts", async () => {
    const c = contracts();
    c.safe(SAFE, [newSigner().address]);
    expect(await erc6551Controller(c.client)(SAFE, {})).toBe(null);
    expect(await erc6551Controller(c.client)(newSigner().address, {})).toBe(null);
    expect(c.calls.map((call) => call.functionName)).toEqual(["token", "token"]);
  });
});

describe("0.9.0: with erc6551Controller, an owner who leaves the Safe that holds the bound token ends the pass", () => {
  class HeadChain extends FakeChain {
    head = 100n;
    async blockNumber(): Promise<bigint> {
      return this.head;
    }
  }
  /// The pass token is held by a token bound account whose own token sits in
  ///  a Safe. Whoever is an owner of that Safe signs for the account.
  function world(owners: PrivateKeyAccount[]) {
    const c = contracts();
    c.bind(TBA, PARENT, SAFE);
    c.safe(
      SAFE,
      owners.map((o) => o.address),
    );
    const verifier: SignatureVerifier = {
      async verify({ address, message, signature }) {
        const signer = await recoverMessageAddress({ message, signature });
        if (!isAddressEqual(address, TBA)) return isAddressEqual(signer, address);
        return c.ownersOfSafe(SAFE).some((o) => isAddressEqual(o, signer));
      },
    };
    const chain = new HeadChain();
    chain.setOwner(TOKEN_ID, TBA);
    const h = buildHarness({ chain, verifier, contractAccounts: { readController: erc6551Controller(c.client) } });
    const claimAs = async (signer: PrivateKeyAccount) => {
      const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${TBA}`);
      const { message } = (await res.json()) as { message: string };
      return h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await signer.signMessage({ message }) }));
    };
    const record = async () => (await h.issuer.stores.passes.get(TOKEN_ID))!;
    const link = async () => new URL((await h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    return { c, h, chain, claimAs, record, link };
  }

  it("the owner who left no longer acts through the link: 409 control_changed, the pass is retired, and its card says its links were reset", async () => {
    const [alice, bob] = [newSigner(), newSigner()];
    const w = world([alice, bob]);
    expect((await w.claimAs(alice)).status).toBe(200);
    const issued = await w.record();
    expect(issued.controller).toBe(SAFE);
    expect(issued.owners).toEqual({ of: TBA, list: [alice.address, bob.address], threshold: 1 });
    const link = await w.link();
    expect((await w.h.post(link, {})).status).toBe(200);
    // Block 110: Alice leaves the Safe. The Safe's address, the bound token
    // and the pass token have not moved.
    w.c.safe(SAFE, [bob.address]);
    w.chain.head = 112n;
    w.h.notified.length = 0;
    const ran = w.h.executed.length;
    const res = await w.h.post(link, { attempt: "2" });
    await expectControlChanged(res);
    expect(w.h.executed.length).toBe(ran);
    expect((await w.record()).lastIssuedTo).toBeNull();
    const told = w.h.notified.filter((n) => n.ctx.content.serial === issued.serial && n.ctx.content.voided === true);
    expect(told.length).toBeGreaterThan(0);
    for (const n of told) expect(n.ctx.content.supersededReason).toBe("reset");
    // Bob claims: a first claim, with new links.
    expect((await w.claimAs(bob)).status).toBe(200);
    expect((await w.record()).serial).not.toBe(issued.serial);
    expect((await w.h.post(await w.link(), {})).status).toBe(200);
    expect((await w.h.post(link, { attempt: "3" })).status).toBe(404);
  });

  it("twin: an owner who is added ends nothing, and the same people claiming again reset nothing", async () => {
    const [alice, bob, carol] = [newSigner(), newSigner(), newSigner()];
    const w = world([alice, bob]);
    expect((await w.claimAs(alice)).status).toBe(200);
    const issued = await w.record();
    const link = await w.link();
    w.c.safe(SAFE, [alice.address, bob.address, carol.address]);
    w.chain.head = 112n;
    expect((await w.h.post(link, {})).status).toBe(200);
    expect((await w.claimAs(bob)).status).toBe(200);
    expect((await w.claimAs(alice)).status).toBe(200);
    expect((await w.record()).serial).toBe(issued.serial);
    expect((await w.h.post(link, { attempt: "2" })).status).toBe(200);
  });

  it("where an owner of that Safe is itself a Safe, it is not read: each claim by the account after its first is a first claim", async () => {
    const [alice, bob] = [newSigner(), newSigner()];
    const w = world([alice, bob]);
    w.c.safe(OTHER_SAFE, [newSigner().address]);
    w.c.safe(SAFE, [alice.address, bob.address, OTHER_SAFE]);
    expect((await w.claimAs(alice)).status).toBe(200);
    const first = await w.record();
    const link = await w.link();
    w.chain.head = 105n;
    expect((await w.claimAs(alice)).status).toBe(200);
    const second = await w.record();
    expect(second.serial).not.toBe(first.serial);
    expect((await w.h.post(link, {})).status).toBe(404);
    expect((await w.h.post(await w.link(), {})).status).toBe(200);
  });

  it("a pass served while only the Safe's address was read (0.8.1): its link goes on working, its next claim resets it once, and from then on an owner who leaves ends it", async () => {
    const [alice, bob] = [newSigner(), newSigner()];
    const w = world([alice, bob]);
    expect((await w.claimAs(alice)).status).toBe(200);
    // As 0.8.1 stored it: the Safe as the controller, and no owners.
    const { owners: _unread, ...as081 } = await w.record();
    await w.h.issuer.stores.passes.put(as081);
    const old = await w.link();
    w.chain.head = 105n;
    // Nothing was held of the owners, so nothing is compared: the link acts.
    expect((await w.h.post(old, {})).status).toBe(200);
    expect((await w.record()).serial).toBe(as081.serial);
    // The next claim: reset once, and the owners are held from here on.
    expect((await w.claimAs(bob)).status).toBe(200);
    const reset = await w.record();
    expect(reset.serial).not.toBe(as081.serial);
    expect(reset.owners?.list).toEqual([alice.address, bob.address]);
    expect((await w.h.post(old, { attempt: "2" })).status).toBe(404);
    // And then no more: the same people claim again and nothing is reset.
    expect((await w.claimAs(alice)).status).toBe(200);
    expect((await w.record()).serial).toBe(reset.serial);
    const link = await w.link();
    // Alice leaves the Safe: found now.
    w.c.safe(SAFE, [bob.address]);
    w.chain.head = 112n;
    await expectControlChanged(await w.h.post(link, {}));
    expect((await w.record()).lastIssuedTo).toBeNull();
  });

  it("the words a person is shown on that link's page", async () => {
    const [alice, bob] = [newSigner(), newSigner()];
    const w = world([alice, bob]);
    expect((await w.claimAs(alice)).status).toBe(200);
    const link = await w.link();
    w.c.safe(SAFE, [bob.address]);
    w.chain.head = 112n;
    const page = await w.h.post(link, { attempt: "1" }, { Accept: "text/html" });
    expect(page.status).toBe(409);
    expect(await page.text()).toContain(CONTROL_CHANGED_WORDS);
  });
});

describe("0.9.0: an account nested more than maxDepth token bound accounts deep is served, and each claim after its first is a first claim", () => {
  /// The standard, on the read of control: "the Pass Issuer SHOULD read who
  ///  controls that holder in turn, to a depth it bounds. ... Where it does
  ///  not read who controls one of these, the point on a controller that is
  ///  not read applies." That point: "it SHOULD answer each claim by the
  ///  account after its first as a first claim, and retire what it issued the
  ///  account before".
  ///
  ///  The readers follow `maxDepth` token bound accounts, counted from the
  ///  account itself (default 4). In a longer row they stop there and answer
  ///  the holder of the last token they followed, with `followed: false`.
  ///  Through 0.8.1 the read threw, and every request for such an account
  ///  answered 503 `read_failed`, its claim included.
  class HeadChain extends FakeChain {
    head = 100n;
    async blockNumber(): Promise<bigint> {
      return this.head;
    }
  }
  const level = (i: number) => getAddress(`0x${(0xc00 + i).toString(16).padStart(40, "0")}`);
  const collection = (i: number) => getAddress(`0x${(0xd00 + i).toString(16).padStart(40, "0")}`);
  /// `depth` token bound accounts in a row, TBA the first: each is bound to
  ///  a token that the next one holds, and `top` holds the last of them.
  function nest(c: ReturnType<typeof contracts>, depth: number, top: Address) {
    const row = [TBA, ...Array.from({ length: depth - 1 }, (_, i) => level(i))];
    row.forEach((account, i) => c.bind(account, collection(i), row[i + 1] ?? top));
  }
  function world(depth: number, options: Erc6551ControllerOptions = {}) {
    const c = contracts();
    const top = newSigner();
    nest(c, depth, top.address);
    const verifier: SignatureVerifier = {
      async verify({ address, message, signature }) {
        const signer = await recoverMessageAddress({ message, signature });
        return isAddressEqual(signer, isAddressEqual(address, TBA) ? top.address : address);
      },
    };
    const chain = new HeadChain();
    chain.setOwner(TOKEN_ID, TBA);
    const h = buildHarness({ chain, verifier, contractAccounts: { readController: erc6551Controller(c.client, options) } });
    const claim = async () => {
      const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${TBA}`);
      const { message } = (await res.json()) as { message: string };
      return h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await top.signMessage({ message }) }));
    };
    return { c, h, top, chain, claim, record: () => h.issuer.stores.passes.get(TOKEN_ID) };
  }
  it.each([
    ["erc6551Controller", erc6551Controller],
    ["contractAccountController", contractAccountController],
  ] as const)("%s: a row of four is read to its top, a row of five is answered at the bound as not followed, and maxDepth: 5 reads it", async (_name, reader) => {
    const top = newSigner().address;
    const four = contracts();
    nest(four, 4, top);
    expect(await reader(four.client)(TBA, {})).toEqual(reader === erc6551Controller ? top : { controller: top });
    const five = contracts();
    nest(five, 5, top);
    // The holder of the last token followed, and no word on what controls it.
    expect(await reader(five.client)(TBA, {})).toEqual({ controller: top, followed: false });
    expect(await reader(five.client, { maxDepth: 5 })(TBA, {})).toEqual(reader === erc6551Controller ? top : { controller: top });
    // A longer row is answered at the same bound, by the account found there.
    const seven = contracts();
    nest(seven, 7, top);
    expect(await reader(seven.client)(TBA, {})).toEqual({ controller: level(4), followed: false });
    // Each further account in the row costs two reads: `token()` and `ownerOf`.
    const count = async (depth: number) => {
      const c = contracts();
      nest(c, depth, top);
      await reader(c.client, { maxDepth: 5 })(TBA, {});
      return c.calls.length;
    };
    expect((await count(5)) - (await count(4))).toBe(2);
    // At the bound nothing more is asked, however long the row is.
    const atBound = async (depth: number) => {
      const c = contracts();
      nest(c, depth, top);
      await reader(c.client)(TBA, {});
      return c.calls.length;
    };
    expect(await atBound(7)).toBe(await atBound(5));
  });

  it.each([
    ["erc6551Controller", erc6551Controller],
    ["contractAccountController", contractAccountController],
  ] as const)("%s: a maxDepth that is not a whole number of 0 or more is refused where the reader is made, and reads nothing", (_name, reader) => {
    // Such a bound would follow no account at all and answer each one as not
    // read: a sale of the bound token would then not be found on a tap.
    for (const maxDepth of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const c = contracts();
      expect(() => reader(c.client, { maxDepth }), String(maxDepth)).toThrow(/maxDepth must be a whole number/);
      expect(c.calls).toEqual([]);
    }
    // 0 is a bound: the account's own token is read, and nothing above it.
    const c = contracts();
    expect(() => reader(c.client, { maxDepth: 0 })).not.toThrow();
  });

  it("the claim of an account in a row of five is served, its link acts, and its next claim is a first claim: a new pass, and the links issued before are retired", async () => {
    const w = world(5);
    const first = await w.claim();
    expect(first.status).toBe(200);
    const issued = (await w.record())!;
    expect(issued.lastIssuedTo).toBe(TBA);
    expect(issued.controller).toBe(w.top.address);
    const link = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    expect((await w.h.post(link, {})).status).toBe(200);
    expect((await w.h.post(link, { attempt: "2" })).status).toBe(200);
    expect((await w.record())!.serial).toBe(issued.serial);
    // The same people claim again. Nothing says who is above the bound now.
    expect((await w.claim()).status).toBe(200);
    const again = (await w.record())!;
    expect(again.serial).not.toBe(issued.serial);
    expect((await w.h.post(link, { attempt: "3" })).status).toBe(404);
    const fresh = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    expect((await w.h.post(fresh, {})).status).toBe(200);
  });

  it("twin: with maxDepth: 5 the same account is followed to its top, and claiming again resets nothing", async () => {
    const w = world(5, { maxDepth: 5 });
    expect((await w.claim()).status).toBe(200);
    const issued = (await w.record())!;
    expect(issued.controller).toBe(w.top.address);
    const link = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    expect((await w.h.post(link, {})).status).toBe(200);
    expect((await w.claim()).status).toBe(200);
    expect((await w.record())!.serial).toBe(issued.serial);
  });

  it("a change of control below the bound is still found on the link: 409 control_changed, and the pass is retired", async () => {
    const w = world(6);
    expect((await w.claim()).status).toBe(200);
    const issued = (await w.record())!;
    expect(issued.controller).toBe(level(4));
    const link = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    expect((await w.h.post(link, {})).status).toBe(200);
    // The token the second account in the row is bound to is sold.
    const buyer = newSigner().address;
    w.c.bind(level(0), collection(1), buyer);
    w.chain.head = 112n;
    await expectControlChanged(await w.h.post(link, { attempt: "2" }));
    expect((await w.record())!.lastIssuedTo).toBeNull();
  });

  it("a change above the bound is not read: the link goes on acting until the account's next claim, which is a first claim and retires it", async () => {
    const w = world(6);
    expect((await w.claim()).status).toBe(200);
    const issued = (await w.record())!;
    const link = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    // The token that the account at the bound is bound to is sold: above the bound.
    w.c.bind(level(4), collection(5), newSigner().address);
    w.chain.head = 112n;
    expect((await w.h.post(link, { attempt: "1" })).status).toBe(200);
    expect((await w.record())!.serial).toBe(issued.serial);
    expect((await w.claim()).status).toBe(200);
    expect((await w.record())!.serial).not.toBe(issued.serial);
    expect((await w.h.post(link, { attempt: "2" })).status).toBe(404);
  });

  it("a Safe at the top of a row of four whose owners were held: when the row grows past the bound its owners are not read, they count as gone, and the pass is retired once", async () => {
    const w = world(4);
    w.c.safe(w.top.address, [newSigner().address, newSigner().address]);
    expect((await w.claim()).status).toBe(200);
    expect((await w.record())!.owners?.list.length).toBe(2);
    const link = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    expect((await w.h.post(link, {})).status).toBe(200);
    w.c.bind(level(2), collection(3), level(3));
    w.c.bind(level(3), collection(4), w.top.address);
    w.chain.head = 112n;
    const issued = (await w.record())!;
    await expectControlChanged(await w.h.post(link, { attempt: "1" }));
    expect((await w.record())!.lastIssuedTo).toBeNull();
    // The card says its links were reset: the token did not move.
    expect(w.h.notified.filter((n) => n.ctx.content.serial === issued.serial && n.ctx.content.voided === true).map((n) => n.ctx.content.supersededReason)).toContain("reset");
    expect((await w.claim()).status).toBe(200);
  });

  it("a pass served in a row of four, whose row then grows to five: its link and its file go on working, nothing is retired, and its account's next claim resets it once", async () => {
    const w = world(4);
    const first = await w.claim();
    expect(first.status).toBe(200);
    const issued = (await w.record())!;
    const link = new URL((await w.h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    const file = new URL(((await first.json()) as { formats: { apple: string } }).formats.apple).pathname;
    expect((await w.h.get(file)).status).toBe(200);
    expect((await w.h.post(link, {})).status).toBe(200);
    // Whoever is at the top puts the last token into one more token bound
    // account of their own. Nobody's control of the pass account changed,
    // and the account at the bound is the one that was held.
    w.c.bind(level(2), collection(3), level(3));
    w.c.bind(level(3), collection(4), w.top.address);
    w.h.notified.length = 0;
    const ran = w.h.executed.length;
    for (let use = 0; use < 2; use++) {
      expect((await w.h.post(link, { attempt: String(use) })).status).toBe(200);
      expect((await w.h.get(file)).status).toBe(200);
    }
    expect(w.h.executed.length).toBe(ran + 2);
    expect((await w.record())!.serial).toBe(issued.serial);
    // Its next claim: a first claim.
    expect((await w.claim()).status).toBe(200);
    expect((await w.record())!.serial).not.toBe(issued.serial);
    expect((await w.h.post(link, { attempt: "after" })).status).toBe(404);
  });
});
