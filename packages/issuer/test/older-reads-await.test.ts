import { describe, expect, it } from "vitest";
import { ACQUIRE_ACTION } from "@erc8426/core";
import { memoryStores, rental4907, type CreateIssuerOptions, type IssuerStores, type PassRecord } from "@erc8426/issuer";

import { TOKEN_ID, buildHarness, newSigner, proof, signChallenge } from "./helpers.js";
import { ID, acquire, act, expectNotOwner, expectReadFailed, holdNextRead, linksOf, recordOf, rotation, stepped, ticks, world, type World } from "./older-reads-world.js";

/// 0.9.0, the fourth of four files. A request takes its read and then
///  waits, and the pass store can change meanwhile. A route that tests its
///  read, awaits something, and then acts on what it looked up before the
///  await acts on a pass that may be gone: a link's action that runs after
///  the link was retired, a rotation by an account that was the holder of
///  record a moment ago. So each route makes its test, or looks its record up
///  once more, in the step that acts.
///
///  Every pass record write is made only over the record it was read from
///  (0.8.0, a store with `replace`), which covers every path that WRITES: a
///  claim, a rotation, a retirement. Each test of the first three groups
///  failed before its fix.

/// One issuer, or two over one store: the request under test is taken by
///  `tapped`, and whatever happens meanwhile by `h`.
function instances(two: boolean, overrides: Partial<CreateIssuerOptions> = {}): { h: World; tapped: World } {
  const stores = memoryStores();
  const h = world({ stores, ...overrides });
  if (!two) return { h, tapped: h };
  return { h, tapped: { ...buildHarness({ stores, chain: h.chain, ...overrides }), chain: h.chain } };
}
const errorOf = async (res: Response) => ((await res.clone().json()) as { error?: string }).error;

/// The harness's actions, telling when one runs.
const actions = (onRun: () => void): CreateIssuerOptions["actions"] => ({
  feed: { description: "Feed the pet", capability: true, bound: "Idempotent; moves no value", execute: () => (onRun(), { fed: true }) },
  levelUp: { description: "Level up", execute: () => (onRun(), { ok: true }) },
});

describe.each([
  ["one instance", false],
  ["two instances over one store", true],
] as const)("0.9.0: a capability link is looked up once more in the step that runs its action (%s)", (_name, two) => {
  it("a link that the buyer's claim retired while its read was in flight runs nothing: 404 unknown_capability", async () => {
    const { h, tapped } = instances(two);
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.own(100n, seller.address);
    expect((await acquire(h, seller)).res.status).toBe(200);
    const links = await linksOf(h);
    const ran = tapped.executed.length;
    // The tap's read is taken while the seller owns, and is slow to come back.
    const held = holdNextRead(h.chain, "ownerOf");
    const tap = tapped.post(links.feed!, {});
    await held.reached;
    // Meanwhile the token is sold and the buyer claims: the link is retired.
    h.chain.own(110n, buyer.address);
    expect((await acquire(h, buyer)).res.status).toBe(200);
    held.release();
    const res = await tap;
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe("unknown_capability");
    expect(tapped.executed.length).toBe(ran);
    expect((await recordOf(h)).lastIssuedTo).toBe(buyer.address);
  });

  it("a link that its holder's rotation request retired while its read was in flight runs nothing", async () => {
    const { h, tapped } = instances(two);
    const holder = newSigner();
    h.chain.own(100n, holder.address);
    expect((await acquire(h, holder)).res.status).toBe(200);
    const leaked = await linksOf(h);
    const ran = tapped.executed.length;
    // Whoever follows the leaked link taps it as the holder rotates.
    const held = holdNextRead(h.chain, "ownerOf");
    const tap = tapped.post(leaked.feed!, {});
    await held.reached;
    expect((await rotation(h, holder)).status).toBe(200);
    held.release();
    const res = await tap;
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe("unknown_capability");
    expect(tapped.executed.length).toBe(ran);
  });

  it("twin: a link whose read was slow and that nothing retired meanwhile runs, once", async () => {
    const { h, tapped } = instances(two);
    const holder = newSigner();
    h.chain.own(100n, holder.address);
    expect((await acquire(h, holder)).res.status).toBe(200);
    const links = await linksOf(h);
    const ran = tapped.executed.length;
    const held = holdNextRead(h.chain, "ownerOf");
    const tap = tapped.post(links.feed!, {});
    await held.reached;
    // Another account is refused meanwhile, and the holder claims again:
    // neither retires anything.
    await expectNotOwner((await acquire(h, newSigner())).res);
    expect((await acquire(h, holder)).res.status).toBe(200);
    held.release();
    expect((await tap).status).toBe(200);
    expect(tapped.executed.length).toBe(ran + 1);
  });
});

describe("0.9.0: a link against a claim, both orders, at every point of the claim's life and across gaps of the microtask queue", () => {
  /// Two instances over one store. The seller holds the pass; the tap is
  ///  taken by one instance, and the sale and the buyer's claim by the other.
  async function race() {
    const seller = newSigner();
    const buyer = newSigner();
    const seen = { answered: false, ran: false, ranAfterAnswer: false };
    const base = memoryStores();
    const origin = world({ stores: base, rateLimit: false });
    const options = { rateLimit: false as const, actions: actions(() => ((seen.ran = true), seen.answered && (seen.ranAfterAnswer = true))) };
    const claims = stepped(base, origin.chain);
    const taps = stepped(base, origin.chain);
    const claiming = buildHarness({ stores: claims.stores, chain: claims.chain, ...options });
    const tapping = buildHarness({ stores: taps.stores, chain: taps.chain, ...options });
    origin.chain.own(100n, seller.address);
    expect((await acquire({ ...claiming, chain: origin.chain }, seller)).res.status).toBe(200);
    const links = await linksOf({ ...claiming, chain: origin.chain });
    const tap = async () => (await tapping.post(links.feed!, {})).status;
    /// The sale, and the buyer's whole claim.
    const claim = async () => {
      origin.chain.own(110n, buyer.address);
      const status = (await acquire({ ...claiming, chain: origin.chain }, buyer)).res.status;
      seen.answered = true;
      return status;
    };
    const check = async (run: string, tapped: number, claimed: number) => {
      expect(claimed, run).toBe(200);
      expect([200, 403, 404], run).toContain(tapped);
      expect(seen.ran, run).toBe(tapped === 200);
      expect(seen.ranAfterAnswer, `${run}: the action ran after the claim that retired its link was answered`).toBe(false);
      expect((await base.passes.get(TOKEN_ID))!.lastIssuedTo, run).toBe(buyer.address);
    };
    return { seen, claims, taps, tap, claim, check };
  }

  it("the action never runs once the claim that retired its link has been answered, and the sweep meets the window", async () => {
    let caught = 0;
    let ranBefore = 0;
    const runs: string[] = [];
    // The tap first: its read is taken while the seller owns, and comes back
    // when the buyer's claim, started in that moment, has made `point` steps.
    for (const gap of [0, 1, 2, 3]) {
      for (let point = 0; ; point++) {
        const r = await race();
        let claimed!: Promise<number>;
        let outran = false;
        let armed = true;
        r.taps.hold.read = async (kind, named) => {
          if (!armed || kind !== "ownerOf" || named !== undefined) return;
          armed = false;
          const from = r.claims.made();
          claimed = r.claim();
          outran = await Promise.race([r.claims.reached(from + point).then(() => false), claimed.then(() => true)]);
          await ticks(gap);
        };
        const tapped = await r.tap();
        const run = `tap first, read back at claim step ${point}, gap ${gap}`;
        await r.check(run, tapped, await claimed);
        if (r.seen.ran) ranBefore++;
        // The read found the seller the owner. Where the tap was answered
        // 404 all the same, its last look found the link retired.
        if (tapped === 404) caught++;
        runs.push(`${point}/${gap}=${tapped}`);
        if (outran) break;
        expect(point).toBeLessThan(400);
      }
    }
    // The claim first: the tap starts when the claim has made `point` steps.
    for (const gap of [0, 1, 2, 3]) {
      for (let point = 0; ; point++) {
        const r = await race();
        const from = r.claims.made();
        const claimed = r.claim();
        const outran = await Promise.race([r.claims.reached(from + point).then(() => false), claimed.then(() => true)]);
        await ticks(gap);
        const tapped = await r.tap();
        await r.check(`claim first, tap at claim step ${point}, gap ${gap}`, tapped, await claimed);
        if (outran) break;
        expect(point).toBeLessThan(400);
      }
    }
    expect(ranBefore, runs.join(" ")).toBeGreaterThan(0);
    expect(caught, runs.join(" ")).toBeGreaterThan(0);
  }, 240_000);
});

describe("0.9.0: a download whose URL was retired while it was being rendered", () => {
  it("is answered as the URL answers a moment later, 404 unknown_capability, and not as a verdict on the holder, who still owns", async () => {
    const h = world();
    const holder = newSigner();
    h.chain.own(100n, holder.address);
    const first = await acquire(h, holder);
    const download = new URL(first.body.formats.apple).pathname;
    const held = holdNextRead(h.chain, "ownerOf");
    const get = h.get(download);
    await held.reached;
    expect((await rotation(h, holder)).status).toBe(200);
    held.release();
    const res = await get;
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe("unknown_capability");
    expect((await h.get(download)).status).toBe(404);
  });

  it("the same where the buyer's claim retired it, and the file is not served", async () => {
    const h = world();
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.own(100n, seller.address);
    const first = await acquire(h, seller);
    const download = new URL(first.body.formats.apple).pathname;
    const held = holdNextRead(h.chain, "ownerOf");
    const get = h.get(download);
    await held.reached;
    h.chain.own(110n, buyer.address);
    expect((await acquire(h, buyer)).res.status).toBe(200);
    held.release();
    const res = await get;
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("application/json");
  });
});

describe("0.9.0: one link of a pass that is still the same card", () => {
  it("ERC-1155: a download whose acquisition URLs were replaced while it was rendered (the unit left and came back, and the log of its leaving arrived meanwhile) is not served", async () => {
    const h = world({ standard: "erc1155", actions: { levelUp: { description: "Level up", execute: () => ({ ok: true }) } }, capability: { enabled: false } });
    const holder = newSigner();
    const buyer = newSigner();
    h.chain.hold(100n, holder.address, 1n);
    const first = await acquire(h, holder, ID);
    expect(first.res.status).toBe(200);
    const download = new URL(first.body.formats.apple).pathname;
    const issued = await recordOf(h, holder.address);
    // Out at 110 and back at 115.
    h.chain.hold(110n, holder.address, 0n);
    h.chain.hold(115n, holder.address, 1n);
    const held = holdNextRead(h.chain, "balanceOf");
    const get = h.get(download);
    await held.reached;
    // The log of block 110 arrives: the card stays, and its URLs are
    // replaced, since the possession they stood for lapsed.
    expect(await h.issuer.onTransfer(ID, holder.address, buyer.address, 110n)).toBe(true);
    const after = await recordOf(h, holder.address);
    expect(after.serial).toBe(issued.serial);
    expect(after.dark).toBeUndefined();
    held.release();
    const res = await get;
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe("unknown_capability");
    expect((await h.get(download)).status).toBe(404);
  });

  it("a link whose subject closed, and which another request ended, while its read was in flight runs nothing", async () => {
    const poll = { open: "5" as string | null, votes: [] as (string | undefined)[] };
    const h = world({
      actions: {
        "vote-yes": {
          description: "Vote yes",
          capability: true,
          bound: "One vote per proposal, enforced elsewhere",
          subject: () => poll.open,
          subjectClosed: ({ subject }: { subject: string }) => subject !== poll.open,
          execute: (ctx) => (poll.votes.push(ctx.subject), { ok: true }),
        },
      },
    });
    const holder = newSigner();
    h.chain.own(100n, holder.address);
    expect((await acquire(h, holder)).res.status).toBe(200);
    const links = await linksOf(h);
    const held = holdNextRead(h.chain, "ownerOf");
    const tap = h.post(links["vote-yes"]!, {});
    await held.reached;
    // Proposal 5 closes and 6 opens. The pass is rendered for another
    // request, which ends the link for 5 and mints one for 6.
    poll.open = "6";
    expect((await linksOf(h))["vote-yes"]).not.toBe(links["vote-yes"]);
    held.release();
    const res = await tap;
    expect(res.status).toBe(404);
    expect(poll.votes).toEqual([]);
  });
});

describe("0.9.0: a rotation request is judged on the record it rotates", () => {
  /// A rental that covers everything but the rotate action: during it the
  ///  owner may still ask for a rotation, and must not be able to disturb
  ///  the renter's pass with it (the rotate route's own rule).
  const policy = () => rental4907({ actions: [ACQUIRE_ACTION, "feed", "water", "levelUp"] });

  it("an owner who was the holder of record when the request came in, and is not when it rotates, does not rotate the renter's pass", async () => {
    const stores = memoryStores();
    const h = world({ stores, entitlement: policy() });
    const house = newSigner();
    const guest = newSigner();
    h.chain.own(100n, house.address);
    expect((await acquire(h, house)).res.status).toBe(200);
    // Block 105: the rental starts.
    h.chain.rent(105n, guest.address);
    // The owner's rotation request: its proof is admitted (rotate is not
    // covered by the rental), and it is still the holder of record.
    const p = await signChallenge(h, house, TOKEN_ID, "rotate");
    const get = stores.passes.get.bind(stores.passes);
    let gets = 0;
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    stores.passes.get = async (key) => {
      // The request's second look at the record waits.
      if (++gets === 2) {
        reach();
        await released;
      }
      return get(key);
    };
    const rotating = h.post(`/wallet-pass/${TOKEN_ID}/rotate`, {}, proof(p));
    await reached;
    // Meanwhile the renter claims: the pass is the renter's now.
    stores.passes.get = get;
    const guests = await acquire(h, guest);
    expect(guests.res.status).toBe(200);
    const guestsRecord = await recordOf(h);
    expect(guestsRecord.lastIssuedTo).toBe(guest.address);
    release();
    await expectNotOwner(await rotating);
    const after = await recordOf(h);
    expect(after.serial).toBe(guestsRecord.serial);
    expect((await h.get(new URL(guests.body.formats.apple).pathname)).status).toBe(200);
  });

  it("a rotation request that waits while the transfer log lands is held to the block kept as it is when it rotates", async () => {
    const stores = memoryStores();
    const h = world({ stores });
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.own(100n, seller.address);
    expect((await acquire(h, seller)).res.status).toBe(200);
    h.chain.own(110n, buyer.address);
    // Retired by a log that carried no block: nothing is kept yet.
    await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address);
    expect((await recordOf(h)).lost).toBeUndefined();
    // The seller's rotation request through a node at 105. Its third look
    // at the record, the one it rotates on, waits.
    h.chain.nodeAt(105n);
    const p = await signChallenge(h, seller, TOKEN_ID, "rotate");
    const get = stores.passes.get.bind(stores.passes);
    let gets = 0;
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    stores.passes.get = async (key) => {
      if (++gets === 3) {
        reach();
        await released;
      }
      return get(key);
    };
    const rotating = h.post(`/wallet-pass/${TOKEN_ID}/rotate`, {}, proof(p));
    await reached;
    // Meanwhile the log of block 110 is delivered again, with its block.
    stores.passes.get = get;
    expect(await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address, 110n)).toBe(true);
    const kept = await recordOf(h);
    expect(kept.lost?.block).toBe("110");
    release();
    await expectReadFailed(await rotating);
    const after = await recordOf(h);
    expect(after.serial).toBe(kept.serial);
    expect(after.lost).toEqual(kept.lost);
  });

  it("twin: one after the other, as before: the owner is refused once the renter holds the pass, and rotates its own pass before", async () => {
    const h = world({ entitlement: policy() });
    const house = newSigner();
    const guest = newSigner();
    h.chain.own(100n, house.address);
    expect((await acquire(h, house)).res.status).toBe(200);
    const first = await recordOf(h);
    h.chain.rent(105n, guest.address);
    expect((await rotation(h, house)).status).toBe(200);
    expect((await recordOf(h)).serial).not.toBe(first.serial);
    expect((await acquire(h, guest)).res.status).toBe(200);
    const guests = await recordOf(h);
    await expectNotOwner(await rotation(h, house));
    expect((await recordOf(h)).serial).toBe(guests.serial);
  });
});

describe("0.9.0: a signed action is placed against the record as it is when the action runs", () => {
  /// A (the holder of record, pass dated 100) sold to S at 105, who never
  ///  claimed and sold to B at 110. `late` reads through a node at 107,
  ///  where S still owns.
  async function twoSales() {
    const stores = memoryStores();
    const now = world({ stores, rateLimit: false });
    const late: World = { ...buildHarness({ stores, chain: now.chain.through(0n), rateLimit: false }), chain: now.chain };
    const lateChain = (late.issuer.chain as unknown) as World["chain"];
    const [a, s, b] = [newSigner(), newSigner(), newSigner()];
    now.chain.own(100n, a.address);
    expect((await acquire(now, a)).res.status).toBe(200);
    now.chain.own(105n, s.address);
    now.chain.own(110n, b.address);
    lateChain.behind = { tag: 3n, head: 3n };
    return { now, late, lateChain, a, s, b };
  }

  it("the buyer's claim lands while the earlier owner's signed action waits on a read: the action is a failed read and does not run", async () => {
    const { now, late, lateChain, s, b } = await twoSales();
    const ran = late.executed.length;
    // S's own read is the first at the tag; the read of the holder of
    // record's entitlement, which its request brings about, is the second.
    const held = holdNextRead(lateChain, "ownerOf", "tag", 1);
    const acting = act(late, s);
    await held.reached;
    expect((await acquire(now, b)).res.status).toBe(200);
    const buyers = await recordOf(now);
    expect(buyers.issuedAtBlock).toBe("110");
    held.release();
    await expectReadFailed(await acting);
    expect(late.executed.length).toBe(ran);
    const after = await recordOf(now);
    expect(after.serial).toBe(buyers.serial);
    expect(after.lastIssuedTo).toBe(b.address);
  });

  it("twin: with no claim in between, the same action retires the holder of record's pass and runs, as the node that answers it allows", async () => {
    const { now, late, s } = await twoSales();
    const ran = late.executed.length;
    expect((await act(late, s)).status).toBe(200);
    expect(late.executed.length).toBe(ran + 1);
    expect((await recordOf(now)).lastIssuedTo).toBeNull();
  });

  it("both orders, at every point of the claim's life and across gaps: the action never runs once the buyer's claim has been answered, and the sweep meets the window", async () => {
    async function race() {
      const [a, s, b] = [newSigner(), newSigner(), newSigner()];
      const seen = { answered: false, ran: false, ranAfterAnswer: false };
      const base = memoryStores();
      const origin = world({ stores: base, rateLimit: false });
      const options = { rateLimit: false as const, actions: actions(() => ((seen.ran = true), seen.answered && (seen.ranAfterAnswer = true))) };
      const claims = stepped(base, origin.chain);
      const acts = stepped(base, origin.chain);
      const now = { ...buildHarness({ stores: claims.stores, chain: claims.chain, ...options }), chain: origin.chain };
      const late = buildHarness({ stores: acts.stores, chain: acts.chain, ...options });
      origin.chain.own(100n, a.address);
      expect((await acquire(now, a)).res.status).toBe(200);
      origin.chain.own(105n, s.address);
      origin.chain.own(110n, b.address);
      acts.chain.behind = { tag: 3n, head: 3n };
      const p = await signChallenge(late, s, TOKEN_ID, "levelUp");
      const action = async () => (await late.post(`/wallet-pass/${TOKEN_ID}/actions/levelUp`, {}, proof(p))).status;
      const claim = async () => {
        const status = (await acquire(now, b)).res.status;
        seen.answered = true;
        return status;
      };
      const check = async (run: string, acted: number, claimed: number) => {
        expect(claimed, run).toBe(200);
        expect([200, 503], run).toContain(acted);
        expect(seen.ran, run).toBe(acted === 200);
        expect(seen.ranAfterAnswer, `${run}: the action ran after the buyer's claim was answered`).toBe(false);
        // Whatever the order, the buyer's pass is the pass.
        expect((await base.passes.get(TOKEN_ID))!.lastIssuedTo, run).toBe(b.address);
      };
      return { seen, claims, acts, action, claim, check };
    }
    let caught = 0;
    let ranBefore = 0;
    const runs: string[] = [];
    // The action first: the read of the holder of record's entitlement that
    // it brings about (its second read at the tag) comes back when the
    // buyer's claim, started in that moment, has made `point` steps.
    for (const gap of [0, 1, 2, 3]) {
      for (let point = 0; ; point++) {
        const r = await race();
        let claimed!: Promise<number>;
        let outran = false;
        let tagReads = 0;
        r.acts.hold.read = async (kind, named) => {
          if (kind !== "ownerOf" || named !== undefined || ++tagReads !== 2) return;
          const from = r.claims.made();
          claimed = r.claim();
          outran = await Promise.race([r.claims.reached(from + point).then(() => false), claimed.then(() => true)]);
          await ticks(gap);
        };
        const acted = await r.action();
        await r.check(`action first, read back at claim step ${point}, gap ${gap}`, acted, await claimed);
        if (r.seen.ran) ranBefore++;
        // The action looked at the record while it was the earlier holder's.
        // Where it was refused all the same, a later look found the buyer's.
        if (acted === 503) caught++;
        runs.push(`${point}/${gap}=${acted}`);
        if (outran) break;
        expect(point).toBeLessThan(400);
      }
    }
    // The claim first: the action starts when the claim has made `point` steps.
    for (const gap of [0, 1, 2, 3]) {
      for (let point = 0; ; point++) {
        const r = await race();
        const from = r.claims.made();
        const claimed = r.claim();
        const outran = await Promise.race([r.claims.reached(from + point).then(() => false), claimed.then(() => true)]);
        await ticks(gap);
        const acted = await r.action();
        await r.check(`claim first, action at claim step ${point}, gap ${gap}`, acted, await claimed);
        if (outran) break;
        expect(point).toBeLessThan(400);
      }
    }
    expect(ranBefore, runs.join(" ")).toBeGreaterThan(0);
    expect(caught, runs.join(" ")).toBeGreaterThan(0);
  }, 240_000);
});

describe("0.9.0: a claim that waits on its write is tested against the block kept as it is when it writes", () => {
  it("the transfer log lands while the seller's claim through a node behind is about to be recorded: the claim is a failed read and nothing is issued", async () => {
    const stores = memoryStores();
    const h = world({ stores });
    const seller = newSigner();
    const buyer = newSigner();
    h.chain.own(100n, seller.address);
    expect((await acquire(h, seller)).res.status).toBe(200);
    h.chain.own(110n, buyer.address);
    // The pass is retired by a log that carried no block, so nothing is kept
    // (as a version before 0.9.0 left every retired pass).
    await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address);
    expect((await recordOf(h)).lost).toBeUndefined();
    // The seller claims through a node at 105. Its claim passes every check
    // and is about to be recorded: in that moment the log of block 110 is
    // delivered again, with its block this time.
    h.chain.nodeAt(105n);
    const replace = stores.passes.replace!.bind(stores.passes);
    let logged = false;
    stores.passes.replace = async (record, read) => {
      if (!logged && record.lastIssuedTo === seller.address) {
        logged = true;
        expect(await h.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address, 110n)).toBe(true);
      }
      return replace(record, read);
    };
    const stale = await acquire(h, seller);
    expect(logged).toBe(true);
    await expectReadFailed(stale.res);
    const after = await recordOf(h);
    expect(after.lastIssuedTo).toBeNull();
    expect(after.lost?.block).toBe("110");
  });
});
