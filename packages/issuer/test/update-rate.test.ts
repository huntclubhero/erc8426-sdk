import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import type { PassContent, PassContext, TokenRef } from "@erc8426/core";
import {
  DEFAULT_UPDATE_INTERVAL_SECONDS,
  IssuerConfigError,
  MAX_UPDATE_INTERVAL_SECONDS,
  kvKeyNamespace,
  kvStores,
  memoryKv,
  memoryStores,
  type ActionContext,
  type CreateIssuerOptions,
  type IssuerProvider,
  type IssuerStores,
  type KeyValueStore,
  type PassRecord,
  type PassStore,
  type RenderContext,
} from "@erc8426/issuer";

import { CONTRACT, FakeChain, TOKEN_ID, buildHarness, claim, createClock, fakeProviders, issuePassTo, newSigner, type Harness, type Notified } from "./helpers.js";

/// Pass Issuer requirements: "A Pass Issuer SHOULD therefore keep the renders
///  and pushes for each pass within a rate it documents, coalescing signals
///  that arrive faster, however many arrive and whoever causes them, but
///  never holding back the update that supersedes, retires, or takes dark a
///  pass, and SHOULD NOT bound them by a count kept for each token, since one
///  account can fill a count for a token before another account claims", and
///  "A Pass Issuer SHOULD NOT push to a pass whose content is unchanged".

const INTERVAL_MS = DEFAULT_UPDATE_INTERVAL_SECONDS * 1000;

/// What the pass shows, set by each test, and every render taken of it.
interface Shown {
  state: string;
  renders: RenderContext[];
}

function rendering(shown: Shown): CreateIssuerOptions["render"] {
  return (ctx) => {
    shown.renders.push(ctx);
    return {
      serial: ctx.serial,
      organizationName: "Example",
      description: ctx.dark ? "dark" : ctx.superseded ? "superseded" : "live",
      title: "Pet",
      primary: [{ key: "state", label: "STATE", value: shown.state }],
    };
  };
}

function harness(overrides: Partial<CreateIssuerOptions> = {}): Harness & { shown: Shown } {
  const shown: Shown = { state: "a", renders: [] };
  return { ...buildHarness({ render: rendering(shown), ...overrides }), shown };
}

const stateOf = (content: PassContent) => content.primary?.[0]?.value;
const pushed = (notified: Notified[], format = "google") => notified.filter((n) => n.format === format).map((n) => n.ctx.content);
/// The marks the owed ledger holds for a pass (`PassStore.owe`): what it is
///  owed, kept beside its record.
const owedMarks = (stores: IssuerStores, key: string = TOKEN_ID) => stores.passes.owedMarks!(key);
/// What a mark is ("s": an update is owed, "r": an update has the pass's
///  turn) and the tries it has counted: its second and third parts.
const kindOf = (mark: string) => mark.split(".")[1];
const triesOf = (mark: string) => Number(mark.split(".")[2]);

type Timed = { clock: { advance(ms: number): void }; issuer: { updatesSettled(): Promise<void> } };

/// Let `ms` pass on the issuer's clock and on its timers, and wait for
///  every update the issuer owes. For a moment at which all of them are due:
///  `updatesSettled` waits for the ones that are not.
async function pass(h: Timed, ms: number): Promise<void> {
  h.clock.advance(ms);
  await vi.advanceTimersByTimeAsync(ms);
  await h.issuer.updatesSettled();
}

/// Let whatever is under way get on: the work a timer or a signal starts is
///  asynchronous (the store, the chain, Web Crypto), and none of it waits on
///  a timer. Turns of the event loop and not a length of time, so that a
///  busy machine changes nothing: each turn waits for a digest of its own,
///  which the work's own digests and signatures finish ahead of.
const realSetTimeout = setTimeout;
async function settle(turns = 40): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await crypto.subtle.digest("SHA-256", new Uint8Array(1));
    await new Promise((resolve) => setImmediate(resolve));
  }
  await new Promise((resolve) => realSetTimeout(resolve, 5));
}

/// Wait until `check` holds. For a step a test has to see reached before
///  it takes the next one.
async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await settle(2);
  }
  throw new Error(`did not come about: ${check.toString()}`);
}

/// As `pass`, for a moment at which an owed update is not due yet: instead
///  of waiting for it, let anything that did start get on.
async function advance(h: Timed, ms: number): Promise<void> {
  h.clock.advance(ms);
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

/// Wait for every update these instances owe, where one of them may have
///  to stand back while another has a pass's turn: it looks again within a
///  second, so time is let pass, a quarter of a second at a go, until all
///  have settled.
async function allSettled(clock: { advance(ms: number): void }, ...issuers: Array<{ updatesSettled(): Promise<void> }>): Promise<void> {
  let settled = false;
  const all = Promise.all(issuers.map((issuer) => issuer.updatesSettled())).then(() => (settled = true));
  for (let i = 0; i < 400 && !settled; i++) {
    await settle(2);
    if (settled) break;
    clock.advance(250);
    await vi.advanceTimersByTimeAsync(250);
  }
  await all;
}

/// Balances per id and account (the ERC-1155 binding).
class FakeChain1155 extends FakeChain {
  balances = new Map<string, bigint>();
  setBalance(id: string, account: Address, balance: bigint): void {
    this.balances.set(`${id}:${account.toLowerCase()}`, balance);
  }
  async balanceOf(token: TokenRef, account: Address): Promise<bigint> {
    this.reads++;
    if (this.failing) throw new Error("rpc unavailable");
    return this.balances.get(`${token.tokenId}:${account.toLowerCase()}`) ?? 0n;
  }
  override async ownerOf(): Promise<Address | null> {
    throw new Error("ownerOf must never be read under the ERC-1155 binding");
  }
}

const ID = "77";

function harness1155(overrides: Partial<CreateIssuerOptions> = {}): Harness & { shown: Shown; chain: FakeChain1155 } {
  const chain = new FakeChain1155();
  return { ...harness({ standard: "erc1155", chain, ...overrides }), chain };
}

/// Every action signed: no capability links, so a lost holding goes dark.
const signedOnly: Partial<CreateIssuerOptions> = {
  actions: { levelUp: { description: "Level up", execute: () => ({ ok: true }) } },
  capability: { enabled: false },
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the rate per pass: coalescing", () => {
  it("ten PassUpdate signals for one pass at one instant cost one render then and one when the interval ends, not ten renders and ten pushes", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    for (let i = 0; i < 10; i++) await h.issuer.onPassUpdate(TOKEN_ID);
    expect(h.shown.renders).toHaveLength(1);
    expect(pushed(h.notified, "google")).toHaveLength(1);
    expect(pushed(h.notified, "apple")).toHaveLength(1);

    await pass(h, INTERVAL_MS);
    // The nine signals that arrived inside the interval: one render, and no
    // push, since the content is what the pass was already pushed.
    expect(h.shown.renders).toHaveLength(2);
    expect(pushed(h.notified, "google")).toHaveLength(1);
    expect(pushed(h.notified, "apple")).toHaveLength(1);
  });

  it("answers the signals that arrive inside the interval with one later update, which carries the newest state", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    h.shown.state = "1";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["1"]);
    // Four more changes, each with its signal, a second apart.
    for (const state of ["2", "3", "4", "5"]) {
      await advance(h, 1000);
      h.shown.state = state;
      await h.issuer.onPassUpdate(TOKEN_ID);
    }
    expect(h.shown.renders).toHaveLength(1);
    expect(pushed(h.notified).map(stateOf)).toEqual(["1"]);
    // Not yet: the interval is measured from the last render.
    await advance(h, INTERVAL_MS - 4000 - 1);
    expect(h.shown.renders).toHaveLength(1);
    await pass(h, 1);
    expect(h.shown.renders).toHaveLength(2);
    expect(pushed(h.notified, "google").map(stateOf)).toEqual(["1", "5"]);
    expect(pushed(h.notified, "apple").map(stateOf)).toEqual(["1", "5"]);
    // Nothing more is owed.
    await pass(h, INTERVAL_MS * 3);
    expect(h.shown.renders).toHaveLength(2);
  });

  it("renders the later update with the updatedAt of the last signal", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, 3000);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    const signalled = (await h.issuer.stores.passes.get(TOKEN_ID))!.updatedAt;
    h.shown.renders.length = 0;
    await pass(h, INTERVAL_MS - 3000);
    expect(h.shown.renders.map((r) => r.updatedAt)).toEqual([signalled]);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.updatedAt).toBe(signalled);
  });

  it("renders a signal at once when the interval has passed since the last render", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    for (const state of ["1", "2", "3"]) {
      h.shown.state = state;
      await h.issuer.onPassUpdate(TOKEN_ID);
      expect(pushed(h.notified).map(stateOf).at(-1)).toBe(state);
      await pass(h, INTERVAL_MS);
    }
    expect(h.shown.renders).toHaveLength(3);
  });

  it("keeps no count: after any number of signals the pass is still updated once per interval", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    for (let round = 0; round < 50; round++) {
      h.shown.state = `round ${round}`;
      for (let i = 0; i < 20; i++) await h.issuer.onPassUpdate(TOKEN_ID);
      await pass(h, INTERVAL_MS);
    }
    // A thousand signals over fifty intervals: the first is rendered at
    // once, and after it one render ends each interval and begins the next.
    // Every state reached the pass.
    expect(h.shown.renders).toHaveLength(51);
    expect(pushed(h.notified).map(stateOf)).toEqual(Array.from({ length: 50 }, (_, round) => `round ${round}`));
  });

  it("keeps a rate for each token of a BatchPassUpdate range on its own", async () => {
    const h = harness();
    const [one, two] = [newSigner(), newSigner()];
    await issuePassTo(h, one, "1");
    await h.issuer.onPassUpdate("1");
    await pass(h, 4000);
    await issuePassTo(h, two, "2");
    h.shown.renders.length = 0;
    await h.issuer.onPassUpdate(1, 2);
    // Token 2 has not been rendered for a signal: at once. Token 1 was, four seconds ago.
    expect(h.shown.renders.map((r) => r.token.tokenId)).toEqual(["2"]);
    await pass(h, INTERVAL_MS - 4000);
    expect(h.shown.renders.map((r) => r.token.tokenId)).toEqual(["2", "1"]);
  });

  it("holds an action's notifyUpdate to the same rate: whoever causes the signal", async () => {
    const h = harness({
      actions: {
        feed: {
          description: "Feed the pet",
          capability: true,
          bound: "Idempotent; moves no value",
          execute: async (ctx: ActionContext) => {
            await ctx.notifyUpdate();
            return { fed: true };
          },
        },
      },
    });
    const links = await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    h.shown.state = "fed once";
    expect((await h.post(links.feed!, { attempt: "1" })).status).toBe(200);
    h.shown.state = "fed twice";
    expect((await h.post(links.feed!, { attempt: "2" })).status).toBe(200);
    expect(pushed(h.notified).map(stateOf)).toEqual(["fed once"]);
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["fed once", "fed twice"]);
    expect(h.shown.renders).toHaveLength(2);
  });

  it("owes the next update to a signal that arrives while a later update is being rendered", async () => {
    // A render that reads the state when it starts and takes its time.
    const shown: Shown = { state: "a", renders: [] };
    let slow: Promise<void> | undefined;
    const h = buildHarness({
      render: async (ctx) => {
        const content = await rendering(shown)(ctx);
        await slow;
        return content;
      },
    });
    await issuePassTo(h, newSigner());
    shown.renders.length = 0;
    await h.issuer.onPassUpdate(TOKEN_ID);
    shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    let finish = () => {};
    slow = new Promise((resolve) => (finish = resolve));
    // The interval ends: the owed update has read "b" and is still rendering.
    await advance(h, INTERVAL_MS);
    await eventually(() => shown.renders.length === 2);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    shown.state = "c";
    await h.issuer.onPassUpdate(TOKEN_ID);
    slow = undefined;
    finish();
    // The update that was being made is made, and the record still says
    // one is owed: the signal that arrived meanwhile.
    await eventually(() => pushed(h.notified).length === 2 && vi.getTimerCount() === 1);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    await eventually(async () => (await owedMarks(h.issuer.stores)).length === 1);
    expect((await owedMarks(h.issuer.stores)).map(kindOf)).toEqual(["s"]);
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b", "c"]);
    expect(shown.renders).toHaveLength(3);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
  });

  it("never pushes an older render after a newer one", async () => {
    // The first render reads the state and is then slow; the owed one is quick.
    const shown: Shown = { state: "1", renders: [] };
    let slow: Promise<void> | undefined;
    const h = buildHarness({
      render: async (ctx) => {
        const content = await rendering(shown)(ctx);
        await slow;
        return content;
      },
    });
    await issuePassTo(h, newSigner());
    let finish = () => {};
    slow = new Promise((resolve) => (finish = resolve));
    const first = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => shown.renders.length === 2);
    await advance(h, 1000);
    slow = undefined;
    shown.state = "2";
    await h.issuer.onPassUpdate(TOKEN_ID);
    // The interval ends while the first render is still on its way: the
    // owed update stands back, and looks again later.
    await advance(h, INTERVAL_MS - 1000);
    await advance(h, 2000);
    expect(pushed(h.notified)).toHaveLength(0);
    expect(shown.renders).toHaveLength(2);
    finish();
    await first;
    expect(pushed(h.notified).map(stateOf)).toEqual(["1"]);
    await allSettled(h.clock, h.issuer);
    expect(pushed(h.notified).map(stateOf)).toEqual(["1", "2"]);
  });

  it("does not push a render that a rotation overtook", async () => {
    const shown: Shown = { state: "a", renders: [] };
    let slow: Promise<void> | undefined;
    const h = buildHarness({
      render: async (ctx) => {
        const content = await rendering(shown)(ctx);
        if (!ctx.superseded) await slow;
        return content;
      },
    });
    await issuePassTo(h, newSigner());
    const serial = (await h.issuer.stores.passes.get(TOKEN_ID))!.serial;
    let finish = () => {};
    slow = new Promise((resolve) => (finish = resolve));
    const update = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => shown.renders.length === 2);
    // The owner resets the links while the update is being rendered.
    await h.issuer.rotate(TOKEN_ID);
    finish();
    await update;
    // The old card's last word is that it was superseded.
    expect(pushed(h.notified).filter((c) => c.serial === serial).map((c) => c.voided)).toEqual([true]);
    // And the update that was overtaken leaves nothing in the ledger: not its own mark, which would hold the pass's turn.
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
  });

  it("holds an update for one interval at most, whatever clock stamped the record", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    // Another instance, whose clock runs an hour ahead, rendered the pass.
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    await h.issuer.stores.passes.put({ ...record, renderedAt: h.clock.now() + 3_600_000 });
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
  });

  it("keeps an update owed when its fresh read cannot be taken, and makes it an interval later", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.chain.failing = true;
    await advance(h, INTERVAL_MS);
    await eventually(() => h.errors.length === 1 && vi.getTimerCount() === 1);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    // Still owed, with one try counted.
    expect((await owedMarks(h.issuer.stores)).map((m) => [kindOf(m), triesOf(m)])).toEqual([["s", 1]]);
    h.chain.failing = false;
    await advance(h, INTERVAL_MS);
    await eventually(() => pushed(h.notified).length === 2);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    await eventually(async () => (await owedMarks(h.issuer.stores)).length === 0);
  });

  it("tries an owed update again after one interval, then two, then four, ten times in all, then gives it up and says so", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.chain.failing = true;
    const failedReads = () => h.errors.filter((e) => !/given up/.test(String(e))).length;
    // The first try when the interval ends, and each one after it when the
    // back off of the one before has ended: seconds since the try before.
    for (const [i, wait] of [10, 10, 20, 40, 80, 160, 320, 640, 1280, 2560].entries()) {
      await advance(h, wait * 1000 - 1);
      expect(failedReads(), `before try ${i + 1}`).toBe(i);
      await advance(h, 1);
      await eventually(() => failedReads() === i + 1);
      await settle();
      // Owed still, by one mark that counts the tries, until the last.
      expect((await owedMarks(h.issuer.stores)).map(triesOf), `after try ${i + 1}`).toEqual(i < 9 ? [i + 1] : []);
    }
    expect(h.errors).toHaveLength(11);
    expect(String(h.errors.at(-1))).toMatch(/given up after 10 tries/);
    expect(vi.getTimerCount()).toBe(0);
    h.chain.failing = false;
    await advance(h, 3 * 3_600_000);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    // The pass's next signal starts afresh.
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
  });
});

describe("the rate per pass: unchanged content", () => {
  it("does not push to a pass whose content is unchanged, and pushes when it changes", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    const signal = async () => {
      await h.issuer.onPassUpdate(TOKEN_ID);
      await pass(h, INTERVAL_MS);
    };
    await signal();
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    await signal();
    await signal();
    expect(h.shown.renders).toHaveLength(3);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    h.shown.state = "b";
    await signal();
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    await signal();
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    // Back to what it showed two pushes ago: that is a change from what it shows now.
    h.shown.state = "a";
    await signal();
    expect(pushed(h.notified, "google").map(stateOf)).toEqual(["a", "b", "a"]);
    expect(pushed(h.notified, "apple").map(stateOf)).toEqual(["a", "b", "a"]);
  });

  it("keeps a digest of the pushed content in the record, and none of the content", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(record.pushedDigest).toMatch(/^[0-9a-f]{64}$/);
    // In Unix seconds, like the record's other times.
    expect(record.renderedAt).toBe(Math.ceil(h.clock.now() / 1000));
    expect(String(record.renderedAt)).toHaveLength(String(record.updatedAt).length);
    expect(JSON.stringify(record)).not.toContain("STATE");
  });

  it("forgets what it pushed when a manifest hands out other content, so the next update is pushed", async () => {
    const h = harness();
    const alice = newSigner();
    await issuePassTo(h, alice);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    const digest = (await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest;
    // The holder adds the pass again while it shows what was pushed: nothing is forgotten.
    expect((await claim(h, alice)).res.status).toBe(200);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBe(digest);
    // The state moves and its signal never arrives. The holder adds the pass
    // again: the manifest's render is "b", and the provider holds that now.
    h.shown.state = "b";
    expect((await claim(h, alice)).res.status).toBe(200);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    // Back to "a", with a signal this time: "a" is the last content pushed,
    // and it is not what the pass shows.
    await pass(h, INTERVAL_MS);
    h.shown.state = "a";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "a"]);
  });

  it("forgets what it pushed when a pass file hands out other content", async () => {
    const h = harness();
    const alice = newSigner();
    await issuePassTo(h, alice);
    await h.issuer.onPassUpdate(TOKEN_ID);
    const { body } = await claim(h, alice);
    const file = new URL(body.formats.apple as string).pathname;
    expect((await h.get(file)).status).toBe(200);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toMatch(/^[0-9a-f]{64}$/);
    h.shown.state = "b";
    expect((await h.get(file)).status).toBe(200);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    await pass(h, INTERVAL_MS);
    h.shown.state = "a";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "a"]);
  });

  it("pushes content it cannot take a digest of, as every update was pushed before", async () => {
    const h = buildHarness({
      render: (ctx) => ({
        serial: ctx.serial,
        organizationName: "Example",
        description: "d",
        title: "t",
        // JSON has no BigInt, so this content has no digest.
        primary: [{ key: "n", label: "N", value: 1n as unknown as number }],
      }),
    });
    await issuePassTo(h, newSigner());
    for (let i = 0; i < 3; i++) {
      await h.issuer.onPassUpdate(TOKEN_ID);
      await pass(h, INTERVAL_MS);
    }
    expect(pushed(h.notified)).toHaveLength(3);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    expect(h.errors).toEqual([]);
  });

  it("does not lose the digest to a signal whose record was read before the push landed", async () => {
    // A store whose next read can be made to come back late, and a provider
    // whose push can be made to take its time.
    const inner = memoryStores();
    let late: Promise<void> | undefined;
    const passes = {
      ...inner.passes,
      async get(key: string) {
        const waitFor = late;
        late = undefined;
        const record = await inner.passes.get(key);
        await waitFor;
        return record;
      },
    };
    const notified: Notified[] = [];
    let slow: Promise<void> | undefined;
    const [google] = fakeProviders(notified) as [IssuerProvider];
    const provider: IssuerProvider = {
      ...google,
      async notifyUpdate(ctx: PassContext) {
        pushing++;
        await slow;
        await google.notifyUpdate!(ctx);
      },
    };
    let pushing = 0;
    const h = harness({ stores: { ...inner, passes }, providers: [provider] });
    await issuePassTo(h, newSigner());
    let land = () => {};
    slow = new Promise((resolve) => (land = resolve));
    const first = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => pushing === 1);
    // A second signal, a second later (so it has `updatedAt` to write),
    // reads the record while the push is still on its way...
    h.clock.advance(1000);
    let arrive = () => {};
    late = new Promise((resolve) => (arrive = resolve));
    const second = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => late === undefined);
    // ...the push lands, and only then does that read come back.
    land();
    await eventually(() => pushed(notified).length === 1);
    await settle();
    arrive();
    await Promise.all([first, second]);
    expect(pushed(notified)).toHaveLength(1);
    expect((await inner.passes.get(TOKEN_ID))!.pushedDigest).toMatch(/^[0-9a-f]{64}$/);
    // So the owed update, which renders the same content, pushes nothing.
    await pass(h, INTERVAL_MS);
    expect(pushed(notified)).toHaveLength(1);
  });

  it("sends the content again by itself when a provider did not take the push, and not a third time once every provider has", async () => {
    const notified: Notified[] = [];
    let refuse = true;
    const [google, apple] = fakeProviders(notified) as [IssuerProvider, IssuerProvider];
    const flaky: IssuerProvider = {
      ...google,
      async notifyUpdate(ctx: PassContext) {
        if (refuse) throw new Error("google unavailable");
        await google.notifyUpdate!(ctx);
      },
    };
    const h = harness({ providers: [flaky, apple] });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(notified, "google")).toHaveLength(0);
    expect(pushed(notified, "apple")).toHaveLength(1);
    // Nothing is remembered as pushed, and the pass is owed the update again.
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    expect((await owedMarks(h.issuer.stores)).map((m) => [kindOf(m), triesOf(m)])).toEqual([["s", 1]]);
    refuse = false;
    // No signal: the issuer sends it again an interval later.
    await advance(h, INTERVAL_MS - 1);
    expect(pushed(notified, "google")).toHaveLength(0);
    await advance(h, 1);
    await eventually(() => pushed(notified, "google").length === 1);
    await eventually(async () => (await owedMarks(h.issuer.stores)).length === 0);
    expect(pushed(notified, "apple")).toHaveLength(2);
    // Taken by every provider now, so the same content is not sent a third time.
    await advance(h, INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, 6 * INTERVAL_MS);
    expect(pushed(notified, "google")).toHaveLength(1);
    expect(pushed(notified, "apple")).toHaveLength(2);
  });
});

describe("the rate per pass: never holding back the update that supersedes, retires, or takes dark a pass", () => {
  it("supersedes at once, inside the interval, when a signal's fresh read finds the token with another owner", async () => {
    const h = harness();
    const alice = newSigner();
    await issuePassTo(h, alice);
    const serial = (await h.issuer.stores.passes.get(TOKEN_ID))!.serial;
    await h.issuer.onPassUpdate(TOKEN_ID);
    // A transfer no watcher has seen, then a signal one second after the last render.
    await pass(h, 1000);
    h.chain.setOwner(TOKEN_ID, newSigner().address);
    const summary = await h.issuer.onPassUpdate(TOKEN_ID);
    expect(summary.rotated).toEqual([TOKEN_ID]);
    const last = pushed(h.notified).at(-1)!;
    expect(last).toMatchObject({ serial, voided: true, supersededReason: "transfer" });
  });

  it("supersedes at once on the owner's rotation, inside the interval", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    const serial = (await h.issuer.stores.passes.get(TOKEN_ID))!.serial;
    await h.issuer.onPassUpdate(TOKEN_ID);
    await h.issuer.onPassUpdate(TOKEN_ID);
    await h.issuer.rotate(TOKEN_ID);
    expect(pushed(h.notified).at(-1)).toMatchObject({ serial, voided: true, supersededReason: "reset" });
  });

  it("does not make an update owed to a card to the card that replaced it", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    await h.issuer.onPassUpdate(TOKEN_ID);
    await h.issuer.rotate(TOKEN_ID);
    const before = h.notified.length;
    h.shown.renders.length = 0;
    await pass(h, INTERVAL_MS);
    expect(h.notified).toHaveLength(before);
    expect(h.shown.renders).toHaveLength(0);
  });

  it("retires at once, inside the interval, when a signal's fresh read finds the token burned", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    const serial = (await h.issuer.stores.passes.get(TOKEN_ID))!.serial;
    await h.issuer.onPassUpdate(TOKEN_ID);
    await pass(h, 1000);
    h.chain.setOwner(TOKEN_ID, null);
    h.shown.renders.length = 0;
    expect((await h.issuer.onPassUpdate(TOKEN_ID)).burned).toEqual([TOKEN_ID]);
    expect(pushed(h.notified).at(-1)).toMatchObject({ serial, voided: true });
    expect(h.shown.renders).toHaveLength(0);
  });

  it("retires at once, inside the interval, an ERC-1155 pass whose account no longer holds", async () => {
    const h = harness1155();
    const alice = newSigner();
    h.chain.setBalance(ID, alice.address, 1n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    await h.issuer.onPassUpdate(ID);
    await pass(h, 1000);
    h.chain.setBalance(ID, alice.address, 0n);
    const summary = await h.issuer.onPassUpdate(ID);
    expect(summary.rotated).toEqual([`${ID}:${alice.address}`]);
    expect(pushed(h.notified).at(-1)).toMatchObject({ voided: true, supersededReason: "transfer" });
  });

  it("takes a pass dark at once, inside the interval, and brings it back at once", async () => {
    const h = harness1155(signedOnly);
    const alice = newSigner();
    h.chain.setBalance(ID, alice.address, 1n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    await h.issuer.onPassUpdate(ID);
    expect(pushed(h.notified).map((c) => c.description)).toEqual(["live"]);
    await pass(h, 1000);
    h.chain.setBalance(ID, alice.address, 0n);
    await h.issuer.onPassUpdate(ID);
    expect(pushed(h.notified).map((c) => c.description)).toEqual(["live", "dark"]);
    await pass(h, 1000);
    h.chain.setBalance(ID, alice.address, 1n);
    await h.issuer.onPassUpdate(ID);
    expect(pushed(h.notified).map((c) => c.description)).toEqual(["live", "dark", "live"]);
  });

  it("pushes a pass that came back from dark the content it showed before it went dark", async () => {
    const h = harness1155(signedOnly);
    const alice = newSigner();
    h.chain.setBalance(ID, alice.address, 1n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    await h.issuer.onPassUpdate(ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    await pass(h, INTERVAL_MS);
    // Dark, then back while it shows "b": the revival pushes "b".
    h.chain.setBalance(ID, alice.address, 0n);
    await h.issuer.onPassUpdate(ID);
    h.chain.setBalance(ID, alice.address, 1n);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "a", "b"]);
    // Back to "a", which is the last content the rate itself pushed. The
    // pass shows "b", so "a" is a change.
    await pass(h, INTERVAL_MS);
    h.shown.state = "a";
    await h.issuer.onPassUpdate(ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "a", "b", "a"]);
  });
});

describe("the rate per pass: kept for each pass, not for each token", () => {
  it("gives each of two passes of one ERC-1155 id its own rate and its own later update", async () => {
    const h = harness1155();
    const [alice, bob] = [newSigner(), newSigner()];
    h.chain.setBalance(ID, alice.address, 1n);
    h.chain.setBalance(ID, bob.address, 1n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    await h.issuer.onPassUpdate(ID);
    // Bob claims four seconds after Alice's pass was rendered for a signal.
    await pass(h, 4000);
    expect((await claim(h, bob, ID)).res.status).toBe(200);
    h.shown.renders.length = 0;
    h.shown.state = "b";
    await h.issuer.onPassUpdate(ID);
    // The signal names the id. Bob's pass is rendered at once; Alice's is owed.
    expect(h.shown.renders.map((r) => r.owner)).toEqual([bob.address]);
    // A second signal inside both intervals: now both are owed, each at the end of its own.
    await advance(h, 1000);
    h.shown.state = "c";
    await h.issuer.onPassUpdate(ID);
    expect(h.shown.renders.map((r) => r.owner)).toEqual([bob.address]);
    await advance(h, INTERVAL_MS - 5000);
    expect(h.shown.renders.map((r) => r.owner)).toEqual([bob.address, alice.address]);
    await pass(h, 4000);
    expect(h.shown.renders.map((r) => r.owner)).toEqual([bob.address, alice.address, bob.address]);
    expect(h.notified.filter((n) => n.format === "google").map((n) => [n.ctx.owner, stateOf(n.ctx.content)])).toEqual([
      [alice.address, "a"],
      [bob.address, "b"],
      [alice.address, "c"],
      [bob.address, "c"],
    ]);
  });

  it("holds one holder's own action to that holder's pass", async () => {
    const h = harness1155({
      actions: {
        feed: {
          description: "Feed",
          capability: true,
          bound: "Idempotent; moves no value",
          execute: async (ctx: ActionContext) => {
            await ctx.notifyUpdate();
            return { fed: true };
          },
        },
      },
    });
    const [alice, bob] = [newSigner(), newSigner()];
    h.chain.setBalance(ID, alice.address, 1n);
    h.chain.setBalance(ID, bob.address, 1n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    expect((await claim(h, bob, ID)).res.status).toBe(200);
    const linkOf = async (account: Address) => new URL((await h.issuer.capabilityLinksFor(ID, account)).feed!).pathname;
    h.shown.renders.length = 0;
    // Alice acts twice, then Bob once: Bob's update does not wait on Alice's.
    expect((await h.post(await linkOf(alice.address), { attempt: "1" })).status).toBe(200);
    expect((await h.post(await linkOf(alice.address), { attempt: "2" })).status).toBe(200);
    expect((await h.post(await linkOf(bob.address), { attempt: "1" })).status).toBe(200);
    expect(h.shown.renders.map((r) => r.owner)).toEqual([alice.address, bob.address]);
  });

  it("does not hold a new holder's pass back by the signals of the pass before it", async () => {
    const h = harness();
    const [alice, bob] = [newSigner(), newSigner()];
    await issuePassTo(h, alice);
    // Signals fill the previous holder's interval, one of them still owed.
    await h.issuer.onPassUpdate(TOKEN_ID);
    await h.issuer.onPassUpdate(TOKEN_ID);
    // The token changes hands and the new owner claims: a new card.
    await issuePassTo(h, bob);
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(record.lastIssuedTo).toBe(bob.address);
    expect(record.renderedAt).toBeUndefined();
    expect(record.pushedDigest).toBeUndefined();
    h.shown.renders.length = 0;
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(h.shown.renders.map((r) => [r.owner, r.serial])).toEqual([[bob.address, record.serial]]);
    expect(pushed(h.notified).at(-1)).toMatchObject({ serial: record.serial });
    expect(stateOf(pushed(h.notified).at(-1)!)).toBe("b");
    // And the new card is owed its own later update, whatever the card
    // before it was still owed.
    h.shown.state = "c";
    await h.issuer.onPassUpdate(TOKEN_ID);
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).at(-1)).toMatchObject({ serial: record.serial });
    expect(stateOf(pushed(h.notified).at(-1)!)).toBe("c");
    expect(h.shown.renders.map((r) => r.serial)).toEqual([record.serial, record.serial]);
  });

  it("does not hold the pass of a token minted again back by the pass that was burned", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.chain.setOwner(TOKEN_ID, null);
    expect((await h.issuer.onPassUpdate(TOKEN_ID)).burned).toEqual([TOKEN_ID]);
    const bob = newSigner();
    await issuePassTo(h, bob);
    h.shown.renders.length = 0;
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(h.shown.renders.map((r) => r.owner)).toEqual([bob.address]);
  });

  it("holds an ERC-1155 transfer that changed a balance to the rate of the pass it concerns", async () => {
    const h = harness1155();
    const [alice, bob] = [newSigner(), newSigner()];
    h.chain.setBalance(ID, alice.address, 3n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    h.shown.renders.length = 0;
    // Three units leave one at a time; the account still holds after each.
    for (const left of [2n, 1n]) {
      h.chain.setBalance(ID, alice.address, left);
      h.shown.state = `${left} left`;
      await h.issuer.onTransfer(ID, alice.address, bob.address);
    }
    expect(pushed(h.notified).map(stateOf)).toEqual(["2 left"]);
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["2 left", "1 left"]);
    expect(h.shown.renders).toHaveLength(2);
  });
});

describe("the rate per pass: more than one instance on one store", () => {
  function twoInstances() {
    const clock = createClock();
    const chain = new FakeChain();
    chain.clock = clock.now;
    const stores = kvStores(memoryKv({ now: clock.now }), { chainId: 1, contract: CONTRACT });
    const shown: Shown = { state: "a", renders: [] };
    const instance = () => {
      const notified: Notified[] = [];
      const h = buildHarness({ stores, chain, now: clock.now, render: rendering(shown), providers: fakeProviders(notified) });
      return { ...h, chain, clock, notified };
    };
    return { clock, chain, shown, a: instance(), b: instance() };
  }
  const both = async (t: ReturnType<typeof twoInstances>, ms: number) => {
    t.clock.advance(ms);
    await vi.advanceTimersByTimeAsync(ms);
    await allSettled(t.clock, t.a.issuer, t.b.issuer);
  };

  it("holds a signal that reaches another instance inside the interval", async () => {
    const t = twoInstances();
    await issuePassTo(t.a, newSigner());
    t.shown.renders.length = 0;
    await t.a.issuer.onPassUpdate(TOKEN_ID);
    expect(t.shown.renders).toHaveLength(1);
    await both(t, 1000);
    t.shown.state = "b";
    await t.b.issuer.onPassUpdate(TOKEN_ID);
    expect(t.shown.renders).toHaveLength(1);
    await both(t, INTERVAL_MS - 1000);
    expect(t.shown.renders).toHaveLength(2);
    expect(pushed(t.b.notified).map(stateOf)).toEqual(["b"]);
  });

  it("makes an update that two instances owe once, and does not push content the other instance pushed", async () => {
    const t = twoInstances();
    await issuePassTo(t.a, newSigner());
    t.shown.renders.length = 0;
    await t.a.issuer.onPassUpdate(TOKEN_ID);
    await both(t, 1000);
    t.shown.state = "b";
    await t.a.issuer.onPassUpdate(TOKEN_ID);
    await t.b.issuer.onPassUpdate(TOKEN_ID);
    expect(t.shown.renders).toHaveLength(1);
    await both(t, INTERVAL_MS - 1000);
    expect(t.shown.renders).toHaveLength(2);
    expect([...pushed(t.a.notified), ...pushed(t.b.notified)].map(stateOf)).toEqual(["a", "b"]);
    // The same content again, signalled at the other instance: rendered, not pushed.
    await both(t, INTERVAL_MS);
    await t.a.issuer.onPassUpdate(TOKEN_ID);
    await t.b.issuer.onPassUpdate(TOKEN_ID);
    await both(t, INTERVAL_MS);
    expect(t.shown.renders).toHaveLength(4);
    expect([...pushed(t.a.notified), ...pushed(t.b.notified)].map(stateOf)).toEqual(["a", "b"]);
  });
});

describe("the rate per pass: configuration", () => {
  it("is on by default, at one update per pass per ten seconds", () => {
    expect(DEFAULT_UPDATE_INTERVAL_SECONDS).toBe(10);
    const defaults = { intervalSeconds: 10, pushUnchanged: false, pushUnchangedAfterSeconds: 3600, timeoutSeconds: 30 };
    expect(harness().issuer.config.updateRate).toEqual(defaults);
    expect(harness({ updateRate: {} }).issuer.config.updateRate).toEqual(defaults);
  });

  it("takes another interval", async () => {
    const h = harness({ updateRate: { intervalSeconds: 60 } });
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    await h.issuer.onPassUpdate(TOKEN_ID);
    await h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, 59_999);
    expect(h.shown.renders).toHaveLength(1);
    await pass(h, 1);
    expect(h.shown.renders).toHaveLength(2);
  });

  it("refuses an interval that is not a positive whole number of seconds", () => {
    for (const intervalSeconds of [0, -1, 0.5, Number.NaN]) expect(() => harness({ updateRate: { intervalSeconds } })).toThrow(IssuerConfigError);
    expect(() => harness({ updateRate: true as unknown as false })).toThrow(/updateRate/);
  });

  it("switched off, renders and pushes for every signal, changed or not, and writes nothing of the rate", async () => {
    const h = harness({ updateRate: false });
    expect(h.issuer.config.updateRate).toBe(false);
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    for (let i = 0; i < 10; i++) await h.issuer.onPassUpdate(TOKEN_ID);
    expect(h.shown.renders).toHaveLength(10);
    expect(pushed(h.notified, "google")).toHaveLength(10);
    expect(pushed(h.notified, "apple")).toHaveLength(10);
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(record.renderedAt).toBeUndefined();
    expect(record.pushedDigest).toBeUndefined();
    // Nothing is owed, so there is nothing to wait for.
    await h.issuer.updatesSettled();
    expect(h.shown.renders).toHaveLength(10);
  });
});

describe("the rate per pass: updatesSettled", () => {
  it("waits, on the real clock, for the update a signal was put off to", async () => {
    vi.useRealTimers();
    const h = harness({ updateRate: { intervalSeconds: 1 }, now: () => Date.now() });
    h.chain.clock = () => Date.now();
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    const started = Date.now();
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    await h.issuer.updatesSettled();
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    expect(h.shown.renders).toHaveLength(2);
  });

  it("does not keep a process alive for an owed update, until updatesSettled is awaited", async () => {
    vi.useRealTimers();
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    try {
      const h = harness({ updateRate: { intervalSeconds: 1 }, now: () => Date.now() });
      h.chain.clock = () => Date.now();
      await issuePassTo(h, newSigner());
      timeouts.mockClear();
      await h.issuer.onPassUpdate(TOKEN_ID);
      await h.issuer.onPassUpdate(TOKEN_ID);
      // The timers set while the two signals were handled: the limit of the
      // first one's render and of its push (30 s each, long cleared), and
      // the owed update's, a second or so away.
      const owed = timeouts.mock.calls.flatMap(([, delay], i) => (delay! > 0 && delay! <= 2000 ? [i] : []));
      expect(owed).toHaveLength(1);
      const timer = timeouts.mock.results[owed[0]!]!.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      const sent = h.issuer.updatesSettled();
      expect(timer.hasRef()).toBe(true);
      await sent;
      expect(h.shown.renders.at(-1)!.superseded).toBe(false);
    } finally {
      timeouts.mockRestore();
    }
  });
});

/// Issuers (processes) on one store and one chain. Every push goes into one
///  list, whichever instance made it.
function onOneStore(overrides: Partial<CreateIssuerOptions> = {}) {
  const clock = createClock();
  const chain = new FakeChain();
  chain.clock = clock.now;
  const kv = memoryKv({ now: clock.now });
  const stores = kvStores(kv, { chainId: 1, contract: CONTRACT });
  const shown: Shown = { state: "a", renders: [] };
  const notified: Notified[] = [];
  const instance = (more: Partial<CreateIssuerOptions> = {}) => ({
    ...buildHarness({ stores, chain, now: clock.now, render: rendering(shown), providers: fakeProviders(notified), ...overrides, ...more }),
    chain,
    clock,
  });
  return { clock, chain, kv, stores, shown, notified, instance };
}

/// A store is written in one of two ways: over the revision that was read
///  (`replace`), or, on a store that has none, by the later write winning
///  (`put`). What is held back or counted here is the write, whichever it is,
///  and the tests named by `both` run on each kind of store.
let written: "over what was read" | "the later write wins" = "over what was read";
function both(name: string, run: () => Promise<void>, timeout?: number) {
  for (const way of ["over what was read", "the later write wins"] as const) {
    it(
      `${name} (a store written so: ${way})`,
      async () => {
        written = way;
        try {
          await run();
        } finally {
          written = "over what was read";
        }
      },
      timeout,
    );
  }
}
function onWrite(inner: PassStore, before: (record: PassRecord) => Promise<void>): PassStore {
  // A spread leaves the store's own atomic writes behind (see stores.ts).
  const { replace, create, ...rest } = inner;
  const put = async (record: PassRecord) => {
    await before(record);
    return inner.put(record);
  };
  if (written === "the later write wins") return { ...rest, put };
  return {
    ...rest,
    put,
    create: create!,
    replace: async (record, read) => {
      await before(record);
      return replace!(record, read);
    },
  };
}

/// A pass store that counts what it is asked: reads and writes of records,
///  and calls on the owed ledger (marks added, marks removed, lists read).
function countingStores() {
  const inner = memoryStores();
  const counts = { gets: 0, puts: 0, owes: 0, settles: 0, lists: 0 };
  const passes = {
    ...onWrite(inner.passes, async () => void counts.puts++),
    async get(key: string) {
      counts.gets++;
      return inner.passes.get(key);
    },
    async owe(key: string, mark: string) {
      counts.owes++;
      return inner.passes.owe!(key, mark);
    },
    async settleOwed(key: string, marks: string[]) {
      counts.settles++;
      return inner.passes.settleOwed!(key, marks);
    },
    async owedMarks(key: string) {
      counts.lists++;
      return inner.passes.owedMarks!(key);
    },
  };
  const reset = () => Object.assign(counts, { gets: 0, puts: 0, owes: 0, settles: 0, lists: 0 });
  return { stores: { ...inner, passes }, counts, reset };
}

describe("the rate per pass: an update that was put off does not depend on the process that put it off", () => {
  it("marks the pass as owed an update, beside its record, before the signal's caller is answered", async () => {
    const s = onOneStore();
    const a = s.instance();
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    expect(await s.stores.passes.owed!()).toEqual([]);
    s.clock.advance(2000);
    s.shown.state = "b";
    expect((await a.issuer.onPassUpdate(TOKEN_ID)).updated).toBe(1);
    const record = (await s.stores.passes.get(TOKEN_ID))!;
    const marks = await owedMarks(s.stores);
    // One mark, for this card, of a signal that was put off: no try has
    // failed, and it is due when the pass's interval ends.
    expect(marks).toHaveLength(1);
    expect(marks[0]!.startsWith(`${record.serial}.s.0.0.`)).toBe(true);
    expect(await s.stores.passes.owed!()).toEqual([{ key: TOKEN_ID, marks }]);
    // Nothing of it is in the record, where another instance's write of the whole record could take it off.
    expect(JSON.stringify(record)).not.toContain("owed");
  });

  it("the sweep on another instance makes the update of a process that ended before its timer ran", async () => {
    const s = onOneStore();
    const a = s.instance();
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.clock.advance(2000);
    s.shown.state = "b";
    await a.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(s.notified).map(stateOf)).toEqual(["a"]);
    // The process ends here: its timer never runs (the fake timers are
    // never advanced). An hour later another instance serves the store.
    s.clock.advance(3_600_000);
    const b = s.instance();
    expect(await b.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(s.notified).map(stateOf)).toEqual(["a", "b"]);
    expect(await owedMarks(s.stores)).toEqual([]);
    // Nothing is owed now: the next sweep reads no chain and renders nothing.
    const reads = s.chain.reads;
    const renders = s.shown.renders.length;
    expect(await b.issuer.sendOwed()).toEqual({ made: 0, left: 0 });
    expect(s.chain.reads).toBe(reads);
    expect(s.shown.renders).toHaveLength(renders);
    expect(await s.stores.passes.owed!()).toEqual([]);
  });

  it("the pass's next signal on another instance makes it, and nothing is owed after", async () => {
    const s = onOneStore();
    const a = s.instance();
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.clock.advance(2000);
    s.shown.state = "b";
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.clock.advance(3_600_000);
    const b = s.instance();
    s.shown.state = "c";
    await b.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(s.notified).map(stateOf)).toEqual(["a", "c"]);
    expect(await owedMarks(s.stores)).toEqual([]);
    expect(await s.stores.passes.owed!()).toEqual([]);
    expect(await b.issuer.sendOwed()).toEqual({ made: 0, left: 0 });
    expect(pushed(s.notified).map(stateOf)).toEqual(["a", "c"]);
  });

  it("the sweep leaves an update whose interval has not ended, and makes it on a later run", async () => {
    const s = onOneStore();
    const a = s.instance();
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.clock.advance(2000);
    s.shown.state = "b";
    await a.issuer.onPassUpdate(TOKEN_ID);
    const b = s.instance();
    const renders = s.shown.renders.length;
    const reads = s.chain.reads;
    expect(await b.issuer.sendOwed()).toEqual({ made: 0, left: 1 });
    // Not its turn: nothing is rendered, and no chain read is taken for it.
    expect(s.shown.renders).toHaveLength(renders);
    expect(s.chain.reads).toBe(reads);
    s.clock.advance(INTERVAL_MS - 2000);
    expect(await b.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(s.notified).map(stateOf)).toEqual(["a", "b"]);
  });

  it("a process that ends while it is making an owed update leaves it owed: another instance makes it once that update's time is up", async () => {
    let hangs = false;
    const s = onOneStore();
    const hanging: CreateIssuerOptions["render"] = (ctx) => (hangs ? new Promise<PassContent>(() => {}) : rendering(s.shown)(ctx));
    const a = s.instance({ render: hanging });
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.clock.advance(2000);
    s.shown.state = "b";
    await a.issuer.onPassUpdate(TOKEN_ID);
    // Its timer runs, the render begins and the process is gone.
    hangs = true;
    await advance(a, INTERVAL_MS - 2000);
    await eventually(async () => (await s.stores.passes.get(TOKEN_ID))!.renderedAt === Math.ceil(s.clock.now() / 1000));
    // The signal's mark is still there, and with it the mark of the update that had the pass's turn.
    expect((await owedMarks(s.stores)).map(kindOf).sort()).toEqual(["r", "s"]);
    // An interval on that update could still be on its way: another instance stands back.
    s.clock.advance(INTERVAL_MS);
    const b = s.instance();
    expect(await b.issuer.sendOwed()).toEqual({ made: 0, left: 1 });
    expect(pushed(s.notified).map(stateOf)).toEqual(["a"]);
    // Past the longest an update can take (a read, a render and a push at their limit), it is owed like any other.
    s.clock.advance(90_000);
    expect(await b.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(s.notified).map(stateOf)).toEqual(["a", "b"]);
    expect(await owedMarks(s.stores)).toEqual([]);
  });

  it("the sweep takes the fresh read first: an owed pass whose token has moved is superseded, not rendered", async () => {
    const s = onOneStore();
    const a = s.instance();
    await issuePassTo(a, newSigner());
    const serial = (await s.stores.passes.get(TOKEN_ID))!.serial;
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.clock.advance(2000);
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.chain.setOwner(TOKEN_ID, newSigner().address);
    s.clock.advance(3_600_000);
    const live = s.shown.renders.filter((r) => !r.superseded).length;
    expect(await s.instance().issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(s.notified).at(-1)).toMatchObject({ serial, voided: true, supersededReason: "transfer" });
    expect(s.shown.renders.filter((r) => !r.superseded)).toHaveLength(live);
    // Nothing is owed to the card that was superseded.
    expect(await owedMarks(s.stores)).toEqual([]);
    expect(await s.stores.passes.owed!()).toEqual([]);
  });

  it("the sweep makes an owed ERC-1155 update for the account it is owed to, and for no other", async () => {
    const h = harness1155();
    const [alice, bob] = [newSigner(), newSigner()];
    h.chain.setBalance(ID, alice.address, 1n);
    h.chain.setBalance(ID, bob.address, 1n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    await h.issuer.onPassUpdate(ID);
    h.clock.advance(4000);
    expect((await claim(h, bob, ID)).res.status).toBe(200);
    h.shown.state = "b";
    // Bob's pass is rendered at once. Alice's is put off.
    await h.issuer.onPassUpdate(ID);
    expect((await h.issuer.stores.passes.owed!()).map((owed) => owed.key)).toEqual([`${ID}:${alice.address.toLowerCase()}`]);
    h.shown.renders.length = 0;
    h.clock.advance(INTERVAL_MS);
    expect(await h.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(h.shown.renders.map((r) => r.owner)).toEqual([alice.address]);
  });

  it("keeps no rate on a pass store without the owed ledger: every signal is rendered and pushed, the operator is told once, and nothing is put off", async () => {
    const inner = memoryStores();
    for (const missing of ["owe", "owedMarks", "settleOwed", "owed"] as const) {
      const { [missing]: _gone, ...passes } = inner.passes;
      const warnings: string[] = [];
      const h = harness({ stores: { ...memoryStores(), passes }, onWarning: (w) => warnings.push(w) });
      expect(warnings.filter((w) => /no owed ledger/.test(w)), missing).toHaveLength(1);
      if (missing !== "owe") continue;
      await issuePassTo(h, newSigner());
      h.shown.renders.length = 0;
      for (const state of ["1", "2", "3"]) {
        h.shown.state = state;
        await h.issuer.onPassUpdate(TOKEN_ID);
      }
      // As before there was a rate: the newest state is on the pass at once.
      expect(pushed(h.notified).map(stateOf)).toEqual(["1", "2", "3"]);
      expect(vi.getTimerCount()).toBe(0);
      const record = (await passes.get(TOKEN_ID))!;
      expect([record.renderedAt, record.pushedDigest, record.pushedAt]).toEqual([undefined, undefined, undefined]);
      expect(await h.issuer.sendOwed()).toEqual({ made: 0, left: 0 });
    }
    // A store that has it, and one told to keep no rate: no warning.
    const quiet: string[] = [];
    harness({ onWarning: (w) => quiet.push(w) });
    const { owed: _owed, ...bare } = memoryStores().passes;
    expect(await harness({ stores: { ...memoryStores(), passes: bare }, updateRate: false, onWarning: (w) => quiet.push(w) }).issuer.sendOwed()).toEqual({ made: 0, left: 0 });
    expect(quiet.filter((w) => /owed ledger|confirmsPush/.test(w))).toEqual([]);
  });

  it("kvStores keeps the owed ledger in sets, beside the records: a mark is listed for its pass and for the sweep, and only the marks named are removed", async () => {
    const kv = memoryKv();
    const { passes } = kvStores(kv, { chainId: 1, contract: CONTRACT });
    const other = `8:${newSigner().address.toLowerCase()}`;
    const sorted = async () => (await passes.owed!()).map((owed) => ({ key: owed.key, marks: [...owed.marks].sort() })).sort((x, y) => x.key.localeCompare(y.key));
    expect(await passes.owed!()).toEqual([]);
    expect(await passes.owedMarks!("7")).toEqual([]);
    await passes.owe!("7", "one");
    await passes.owe!("7", "two|with a bar");
    await passes.owe!(other, "one");
    expect((await passes.owedMarks!("7")).sort()).toEqual(["one", "two|with a bar"]);
    expect(await sorted()).toEqual([
      { key: "7", marks: ["one", "two|with a bar"] },
      { key: other, marks: ["one"] },
    ]);
    // Removing takes exactly the marks named, and is not troubled by one that is not there.
    await passes.settleOwed!("7", ["one", "never there"]);
    expect(await passes.owedMarks!("7")).toEqual(["two|with a bar"]);
    expect(await sorted()).toEqual([
      { key: "7", marks: ["two|with a bar"] },
      { key: other, marks: ["one"] },
    ]);
    // A record written whole, by any instance, changes none of it.
    await passes.put({ tokenId: "7", serial: "s", generation: 0, lastIssuedTo: null, links: {}, downloads: {}, updatedAt: 1, rotatedAt: 1 });
    expect(await passes.owedMarks!("7")).toEqual(["two|with a bar"]);
    // Two sets hold a mark: the pass's own, and the collection's.
    const ns = kvKeyNamespace({ chainId: 1, contract: CONTRACT });
    expect(await kv.setMembers!(`${ns}owed:7`)).toEqual(["two|with a bar"]);
    expect((await kv.setMembers!(`${ns}owed`)).sort()).toEqual(["7|two|with a bar", `${other}|one`].sort());
    await passes.settleOwed!("7", ["two|with a bar"]);
    await passes.settleOwed!(other, ["one"]);
    expect(await passes.owed!()).toEqual([]);
    expect(await kv.setMembers!(`${ns}owed`)).toEqual([]);
  });

  it("kvStores has no owed ledger on a key-value store without the set operations: a list read and written back is what the ledger is not", () => {
    const { setAdd: _a, setRemove: _r, setMembers: _m, ...withoutSets } = memoryKv();
    const { passes } = kvStores(withoutSets as KeyValueStore, { chainId: 1, contract: CONTRACT });
    expect([passes.owe, passes.owedMarks, passes.settleOwed, passes.owed]).toEqual([undefined, undefined, undefined, undefined]);
    const warnings: string[] = [];
    harness({ stores: kvStores(withoutSets as KeyValueStore, { chainId: 1, contract: CONTRACT }), onWarning: (w) => warnings.push(w) });
    expect(warnings.filter((w) => /no owed ledger/.test(w))).toHaveLength(1);
  });

  it("a render that throws when the interval ends leaves the pass owed, and the next try makes the update", async () => {
    const shown: Shown = { state: "a", renders: [] };
    let renderFails = false;
    const h = buildHarness({
      render: (ctx) => {
        if (renderFails && !ctx.superseded) throw new Error("rpc unavailable while reading the pet");
        return rendering(shown)(ctx);
      },
    });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    renderFails = true;
    await advance(h, INTERVAL_MS);
    await eventually(() => h.errors.length === 1 && vi.getTimerCount() === 1);
    expect((await owedMarks(h.issuer.stores)).map((m) => [kindOf(m), triesOf(m)])).toEqual([["s", 1]]);
    renderFails = false;
    await advance(h, INTERVAL_MS);
    await eventually(() => pushed(h.notified).length === 2);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    await eventually(async () => (await owedMarks(h.issuer.stores)).length === 0);
  });

  it("a render that throws for a signal leaves the pass owed: the sweep, or this process an interval later, makes the update", async () => {
    for (const by of ["sweep", "timer"] as const) {
      const shown: Shown = { state: "a", renders: [] };
      let renderFails = false;
      const h = buildHarness({
        render: (ctx) => {
          if (renderFails) throw new Error("rpc unavailable while reading the pet");
          return rendering(shown)(ctx);
        },
      });
      await issuePassTo(h, newSigner());
      renderFails = true;
      expect((await h.issuer.onPassUpdate(TOKEN_ID)).updated).toBe(1);
      expect(pushed(h.notified)).toHaveLength(0);
      expect((await owedMarks(h.issuer.stores)).map((m) => [kindOf(m), triesOf(m)])).toEqual([["s", 1]]);
      renderFails = false;
      if (by === "timer") {
        await advance(h, INTERVAL_MS);
        await eventually(() => pushed(h.notified).length === 1);
      } else {
        h.clock.advance(INTERVAL_MS);
        expect(await h.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
      }
      expect(pushed(h.notified).map(stateOf), by).toEqual(["a"]);
    }
  });

  it("sets one timer for a pass however many of its signals are put off: one read and one render when the interval ends", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    for (let i = 0; i < 5; i++) await h.issuer.onPassUpdate(TOKEN_ID);
    const reads = h.chain.reads;
    h.shown.renders.length = 0;
    await pass(h, INTERVAL_MS);
    // The owner read and the entitlement read of one update.
    expect(h.chain.reads - reads).toBe(2);
    expect(h.shown.renders).toHaveLength(1);
  });

  it("makes the updates that fall due together one at a time, as a batch's are", async () => {
    let running = 0;
    let most = 0;
    let renders = 0;
    const h = buildHarness({
      render: async (ctx) => {
        running++;
        renders++;
        most = Math.max(most, running);
        await new Promise((resolve) => setImmediate(resolve));
        running--;
        return { serial: ctx.serial, organizationName: "Example", description: "d", title: "t", primary: [{ key: "n", label: "N", value: renders }] };
      },
    });
    const owner = newSigner();
    const ids = ["1", "2", "3", "4", "5", "6"];
    for (const id of ids) await issuePassTo(h, owner, id);
    await h.issuer.onPassUpdate(1, 6);
    expect(most).toBe(1);
    // A second BatchPassUpdate inside the interval: all six are put off, to the same moment.
    most = 0;
    renders = 0;
    await h.issuer.onPassUpdate(1, 6);
    expect(renders).toBe(0);
    await pass(h, INTERVAL_MS);
    expect(renders).toBe(6);
    expect(most).toBe(1);
  });

  it("keeps making the next update for as long as signals keep arriving while the one before is made", async () => {
    // A render that reads the state when it starts and can be held.
    const shown: Shown = { state: "0", renders: [] };
    let slow: Promise<void> | undefined;
    const h = buildHarness({
      render: async (ctx) => {
        const content = await rendering(shown)(ctx);
        await slow;
        return content;
      },
    });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    shown.state = "1";
    await h.issuer.onPassUpdate(TOKEN_ID);
    // Five intervals. In each, the owed update is being rendered when the
    // next signal arrives.
    for (let round = 2; round <= 6; round++) {
      let finish = () => {};
      slow = new Promise((resolve) => (finish = resolve));
      const made = pushed(h.notified).length;
      const renders = shown.renders.length;
      await advance(h, INTERVAL_MS);
      await eventually(() => shown.renders.length === renders + 1);
      shown.state = String(round);
      await h.issuer.onPassUpdate(TOKEN_ID);
      slow = undefined;
      finish();
      // Made, and the timer for the signal that arrived meanwhile is set.
      await eventually(() => pushed(h.notified).length === made + 1 && vi.getTimerCount() === 1);
    }
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    expect(h.errors).toEqual([]);
  });

  it("sets its timer again when it ran a moment before the pass's turn", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    // The same render, stamped one second later (by a clock a second ahead).
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    await h.issuer.stores.passes.put({ ...record, renderedAt: record.renderedAt! + 1 });
    await advance(h, INTERVAL_MS);
    await eventually(() => vi.getTimerCount() === 1);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    await pass(h, 1000);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
  });

  it("updatesSettled waits for the update of a signal that was put off while it waited", async () => {
    const shown: Shown = { state: "a", renders: [] };
    let slow: Promise<void> | undefined;
    const h = buildHarness({
      render: async (ctx) => {
        const content = await rendering(shown)(ctx);
        await slow;
        return content;
      },
    });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    let finish = () => {};
    slow = new Promise((resolve) => (finish = resolve));
    await advance(h, INTERVAL_MS);
    await eventually(() => shown.renders.length === 3);
    // The owed update is being rendered. Something starts to wait, and a signal arrives.
    let seen: unknown[] | undefined;
    const waiting = h.issuer.updatesSettled().then(() => (seen = pushed(h.notified).map(stateOf)));
    shown.state = "c";
    await h.issuer.onPassUpdate(TOKEN_ID);
    slow = undefined;
    finish();
    await eventually(() => pushed(h.notified).length === 2 && vi.getTimerCount() === 1);
    await settle();
    expect(seen).toBeUndefined();
    await advance(h, INTERVAL_MS);
    await waiting;
    expect(seen).toEqual(["a", "b", "c"]);
  });
});

describe("the rate per pass: what a signal costs", () => {
  both("a signal that is put off costs one read of its record and one mark beside it; its second writes the record once", async () => {
    const { stores, counts, reset } = countingStores();
    const h = harness({ stores });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.clock.advance(1000);
    reset();
    h.shown.renders.length = 0;
    for (let i = 0; i < 100; i++) await h.issuer.onPassUpdate(TOKEN_ID);
    expect(h.shown.renders).toHaveLength(0);
    // `updatedAt` moved once. Nothing else is written to the record: what
    // the pass is owed is beside it, one mark for each signal.
    expect(counts).toEqual({ gets: 100, puts: 1, owes: 100, settles: 0, lists: 0 });
    expect(await owedMarks(stores)).toHaveLength(100);
    // One update answers them all, and takes every mark off in one call.
    reset();
    await pass(h, INTERVAL_MS);
    expect(h.shown.renders).toHaveLength(1);
    expect(await owedMarks(stores)).toEqual([]);
    expect(counts.settles).toBe(1);
  });

  both("an update costs four reads and two writes of its record, and three calls on the ledger; the update of a signal that was put off, one read of the record less and one of the ledger more", async () => {
    const { stores, counts, reset } = countingStores();
    const h = harness({ stores });
    await issuePassTo(h, newSigner());
    reset();
    await h.issuer.onPassUpdate(TOKEN_ID);
    // Read for the signal, read when the turn is taken, read before the
    // push, read after it. Written for the stamp and for the digest (and
    // once a second for `updatedAt`, not here). The ledger: this update's
    // own mark, the list, the removal.
    expect(counts).toEqual({ gets: 4, puts: 2, owes: 1, settles: 1, lists: 1 });
    h.clock.advance(1000);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    reset();
    await pass(h, INTERVAL_MS - 1000);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    // One look at the ledger before the turn is taken; and the record the
    // turn was taken on serves the fresh read, where a signal reads it first.
    expect(counts).toEqual({ gets: 3, puts: 2, owes: 1, settles: 1, lists: 2 });
    // Unchanged content: no push, and so no read and no write for the digest.
    await h.issuer.onPassUpdate(TOKEN_ID);
    reset();
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    expect(counts).toEqual({ gets: 2, puts: 1, owes: 1, settles: 1, lists: 2 });
  });
});

describe("the rate per pass: the digest names only what was delivered", () => {
  it("a push that a provider refused takes the digest away: a change back to what was pushed before is pushed", async () => {
    const notified: Notified[] = [];
    const [google, apple] = fakeProviders(notified) as [IssuerProvider, IssuerProvider];
    let appleDown = false;
    const flakyApple: IssuerProvider = {
      ...apple,
      async notifyUpdate(ctx: PassContext) {
        if (appleDown) throw new Error("apple store unavailable");
        await apple.notifyUpdate!(ctx);
      },
    };
    const h = harness({ providers: [google, flakyApple] });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeDefined();
    await pass(h, INTERVAL_MS);
    h.shown.state = "b";
    appleDown = true;
    await h.issuer.onPassUpdate(TOKEN_ID);
    // Google took "b" and Apple did not: what the copies show is not known.
    expect(pushed(notified, "google").map(stateOf)).toEqual(["a", "b"]);
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect([record.pushedDigest, record.pushedAt]).toEqual([undefined, undefined]);
    // Apple is back, and the state has gone back to "a" by the time the
    // issuer sends the update again. "a" is what the digest named before
    // "b": it is pushed all the same, since Google shows "b".
    appleDown = false;
    h.shown.state = "a";
    await advance(h, INTERVAL_MS);
    await eventually(() => pushed(notified, "apple").length === 2);
    expect(pushed(notified, "google").map(stateOf)).toEqual(["a", "b", "a"]);
    expect(pushed(notified, "apple").map(stateOf)).toEqual(["a", "a"]);
  });

  it("content with no digest takes the older digest away", async () => {
    let plain = true;
    const h = buildHarness({
      render: (ctx) => ({
        serial: ctx.serial,
        organizationName: "Example",
        description: "d",
        title: "t",
        primary: [{ key: "n", label: "N", value: plain ? 1 : (1n as unknown as number) }],
      }),
    });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeDefined();
    await pass(h, INTERVAL_MS);
    plain = false;
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    await pass(h, INTERVAL_MS);
    plain = true;
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified)).toHaveLength(3);
  });

  it("does not remember a push that landed after the pass went dark", async () => {
    const notified: Notified[] = [];
    let slow: Promise<void> | undefined;
    const [google] = fakeProviders(notified) as [IssuerProvider];
    const provider: IssuerProvider = {
      ...google,
      async notifyUpdate(ctx: PassContext) {
        pushing++;
        if (ctx.content.description === "live") await slow;
        await google.notifyUpdate!(ctx);
      },
    };
    let pushing = 0;
    const h = harness1155({ ...signedOnly, providers: [provider] });
    const alice = newSigner();
    h.chain.setBalance(ID, alice.address, 1n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    let land = () => {};
    slow = new Promise((resolve) => (land = resolve));
    const update = h.issuer.onPassUpdate(ID);
    await eventually(() => pushing === 1);
    // The holding is lost while the live push is on its way.
    h.chain.setBalance(ID, alice.address, 0n);
    await h.issuer.checkHoldings(ID);
    land();
    await update;
    const dark = (await h.issuer.stores.passes.get(`${ID}:${alice.address.toLowerCase()}`))!;
    expect(dark.dark).toBe(true);
    expect(dark.pushedDigest).toBeUndefined();
  });

  it("counts what a provider says decides its push beside the content: a new template is pushed, once", async () => {
    const sent: string[] = [];
    let template = "v1";
    const provider: IssuerProvider = {
      format: "google",
      confirmsPush: true,
      async acquisitionUrl(ctx: PassContext) {
        return `https://pay.google.com/gp/v/save/${ctx.content.serial}`;
      },
      async notifyUpdate(ctx: PassContext) {
        sent.push(`${template}:${String(stateOf(ctx.content))}`);
      },
      pushInputs: () => ({ template }),
    };
    const h = harness({ providers: [provider] });
    await issuePassTo(h, newSigner());
    const signal = async () => {
      await h.issuer.onPassUpdate(TOKEN_ID);
      await pass(h, INTERVAL_MS);
    };
    await signal();
    await signal();
    expect(sent).toEqual(["v1:a"]);
    // A deploy: a new class template, a new language, another message.
    template = "v2";
    await signal();
    await signal();
    expect(sent).toEqual(["v1:a", "v2:a"]);
  });

  it("pushes when a provider cannot say what its push depends on", async () => {
    const notified: Notified[] = [];
    const [google] = fakeProviders(notified) as [IssuerProvider];
    const h = harness({
      providers: [
        {
          ...google,
          pushInputs: () => {
            throw new Error("template service unavailable");
          },
        },
      ],
    });
    await issuePassTo(h, newSigner());
    for (let i = 0; i < 3; i++) {
      await h.issuer.onPassUpdate(TOKEN_ID);
      await pass(h, INTERVAL_MS);
    }
    expect(pushed(notified)).toHaveLength(3);
  });

  it("bounds hung push inputs within the render budget, then recovers the comparison", async () => {
    const notified: Notified[] = [];
    const [google] = fakeProviders(notified) as [IssuerProvider];
    const shown: Shown = { state: "a", renders: [] };
    let renderDelay = 0;
    let hanging = false;
    let entered = false;
    let rejectInputs = () => {};
    const h = {
      ...buildHarness({
        updateRate: { timeoutSeconds: 1 },
        render: async (ctx) => {
          const content = rendering(shown)(ctx);
          if (renderDelay) await new Promise((resolve) => setTimeout(resolve, renderDelay));
          return content;
        },
        providers: [{
          ...google,
          pushInputs: () => {
            if (!hanging) return "template";
            entered = true;
            return new Promise<unknown>((_, reject) => {
              rejectInputs = () => reject(new Error("late template failure"));
            });
          },
        }],
      }),
      shown,
    };
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeDefined();
    await pass(h, INTERVAL_MS);

    shown.state = "b";
    renderDelay = 600;
    hanging = true;
    let done = false;
    const update = h.issuer.onPassUpdate(TOKEN_ID).then(() => (done = true));
    await eventually(() => shown.renders.length === 3);
    await advance(h, 600);
    expect(entered).toBe(true);
    await advance(h, 399);
    expect(done).toBe(false);
    await advance(h, 1);
    expect(done).toBe(true);
    await update;
    expect(pushed(notified).map(stateOf)).toEqual(["a", "b"]);
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect([record.pushedDigest, record.pushedAt]).toEqual([undefined, undefined]);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
    expect(h.errors).toEqual([]);

    // A hook that fails after its deadline causes no late write or push.
    hanging = false;
    renderDelay = 0;
    rejectInputs();
    await settle();
    expect(pushed(notified)).toHaveLength(2);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);

    await pass(h, INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeDefined();
    await pass(h, INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(notified).map(stateOf)).toEqual(["a", "b", "b"]);
  });

  it("starts no push inputs when a render returns after its timeout", async () => {
    const notified: Notified[] = [];
    const [google] = fakeProviders(notified) as [IssuerProvider];
    const shown: Shown = { state: "a", renders: [] };
    let delayNext = false;
    let inputs = 0;
    const h = {
      ...buildHarness({
        updateRate: { timeoutSeconds: 1 },
        providers: [{ ...google, pushInputs: () => ++inputs }],
        render: async (ctx) => {
          const content = rendering(shown)(ctx);
          if (delayNext) {
            delayNext = false;
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
          return content;
        },
      }),
      shown,
    };
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    await pass(h, INTERVAL_MS);
    shown.state = "b";
    delayNext = true;
    const before = inputs;
    const update = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => !delayNext);
    await advance(h, 1000);
    await update;
    expect(h.errors.map(String)).toEqual(["Error: the render did not settle within 1 s"]);
    await advance(h, 500);
    expect(inputs).toBe(before);
    expect(pushed(notified).map(stateOf)).toEqual(["a"]);
    expect((await owedMarks(h.issuer.stores)).map(triesOf)).toEqual([1]);
    await pass(h, INTERVAL_MS);
    await eventually(() => pushed(notified).length === 2);
    expect(pushed(notified).map(stateOf)).toEqual(["a", "b"]);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
  });

  it("a sweep continues to the next pass after push inputs never settle", async () => {
    const notified: Notified[] = [];
    const [google] = fakeProviders(notified) as [IssuerProvider];
    let hanging = false;
    let entered = false;
    const h = harness({
      updateRate: { timeoutSeconds: 1 },
      providers: [{ ...google, pushInputs: (ctx) => {
        if (!hanging || ctx.token.tokenId !== TOKEN_ID) return "template";
        entered = true;
        return new Promise(() => {});
      } }],
    });
    const other = String(BigInt(TOKEN_ID) + 1n);
    await issuePassTo(h, newSigner());
    await issuePassTo(h, newSigner(), other);
    await h.issuer.onPassUpdate(TOKEN_ID, other);
    h.shown.state = "b";
    h.clock.advance(1000);
    await h.issuer.onPassUpdate(TOKEN_ID, other);
    h.clock.advance(INTERVAL_MS);
    hanging = true;
    notified.length = 0;
    const order = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      let done = false;
      const sweep = h.issuer.sendOwed().then((summary) => { done = true; return summary; });
      await eventually(() => entered);
      await advance(h, 999);
      expect(done).toBe(false);
      await advance(h, 1);
      expect(done).toBe(true);
      expect(await sweep).toEqual({ made: 2, left: 0 });
      expect(notified.map((n) => n.ctx.token.tokenId)).toEqual([TOKEN_ID, other]);
      expect(await h.issuer.stores.passes.owed!()).toEqual([]);
      await pass(h, INTERVAL_MS);
    } finally {
      order.mockRestore();
    }
  });

  it.each(["manifest", "pass file"])("a %s request completes when push inputs never settle", async (kind) => {
    const notified: Notified[] = [];
    let hanging = false;
    let entered = false;
    const h = harness({
      updateRate: { timeoutSeconds: 1 },
      providers: fakeProviders(notified).map((p) => ({ ...p, pushInputs: () => {
        if (!hanging) return "template";
        entered = true;
        return new Promise(() => {});
      } })),
    });
    const owner = newSigner();
    await issuePassTo(h, owner);
    const { body } = await claim(h, owner);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeDefined();
    hanging = true;
    let done = false;
    const request = (kind === "manifest" ? claim(h, owner).then(({ res }) => res) : h.get(body.formats.apple))
      .then((res) => { done = true; return res; });
    await eventually(() => entered);
    await advance(h, 999);
    expect(done).toBe(false);
    await advance(h, 1);
    expect(done).toBe(true);
    expect((await request).status).toBe(200);
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect([record.pushedDigest, record.pushedAt]).toEqual([undefined, undefined]);
    expect(pushed(notified)).toHaveLength(1);
  });

  it("compares image bytes: a change in an image given as bytes is pushed, and the bytes are never written out as text", async () => {
    let pixel = 1;
    // A megabyte of image, as a Uint8Array and as a Node Buffer.
    const image = (first: number, as: "bytes" | "buffer") => {
      const data = new Uint8Array(1_000_000).fill(7);
      data[0] = first;
      return as === "buffer" ? Buffer.from(data) : data;
    };
    for (const as of ["bytes", "buffer"] as const) {
      const h = buildHarness({
        render: (ctx) => ({ serial: ctx.serial, organizationName: "Example", description: "d", title: "t", images: { hero: { data: image(pixel, as) } } }),
      });
      await issuePassTo(h, newSigner());
      const texts = vi.spyOn(JSON, "stringify");
      try {
        await h.issuer.onPassUpdate(TOKEN_ID);
        await pass(h, INTERVAL_MS);
        await h.issuer.onPassUpdate(TOKEN_ID);
        expect(pushed(h.notified), as).toHaveLength(1);
        await pass(h, INTERVAL_MS);
        pixel++;
        await h.issuer.onPassUpdate(TOKEN_ID);
        expect(pushed(h.notified), as).toHaveLength(2);
        const longest = Math.max(...texts.mock.results.map((r) => (typeof r.value === "string" ? r.value.length : 0)));
        expect(longest).toBeLessThan(10_000);
      } finally {
        texts.mockRestore();
      }
    }
  });
});

describe("the rate per pass: a pass that went dark", () => {
  for (const updateRate of [undefined, false] as const) {
    it(`does not push a live render that was on its way when the pass went dark (the rate ${updateRate === false ? "off" : "on"})`, async () => {
      const shown: Shown = { state: "a", renders: [] };
      let slow: Promise<void> | undefined;
      const h = harness1155({
        ...signedOnly,
        ...(updateRate === false ? { updateRate } : {}),
        render: async (ctx) => {
          const content = await rendering(shown)(ctx);
          if (!ctx.dark) await slow;
          return content;
        },
      });
      const alice = newSigner();
      h.chain.setBalance(ID, alice.address, 1n);
      expect((await claim(h, alice, ID)).res.status).toBe(200);
      let finish = () => {};
      slow = new Promise((resolve) => (finish = resolve));
      const update = h.issuer.onPassUpdate(ID);
      await eventually(() => shown.renders.filter((r) => !r.dark).length === 2);
      // The holding is lost while the live render is on its way.
      h.chain.setBalance(ID, alice.address, 0n);
      await h.issuer.checkHoldings(ID);
      expect(pushed(h.notified).map((c) => c.description)).toEqual(["dark"]);
      finish();
      await update;
      expect(pushed(h.notified).map((c) => c.description)).toEqual(["dark"]);
      // Nothing is owed to a pass that is dark, and nothing holds its turn for when it comes back.
      if (updateRate !== false) expect(await owedMarks(h.issuer.stores, `${ID}:${alice.address.toLowerCase()}`)).toEqual([]);
    });
  }
});

describe("the rate per pass: a call that never settles", () => {
  /// A provider whose next push never answers.
  function hangingOnce(notified: Notified[]) {
    const [google] = fakeProviders(notified) as [IssuerProvider];
    const state = { hang: true };
    const provider: IssuerProvider = {
      ...google,
      notifyUpdate(ctx: PassContext) {
        if (!state.hang) return google.notifyUpdate!(ctx);
        state.hang = false;
        return new Promise<void>(() => {});
      },
    };
    return { provider, state };
  }

  it("gives up a push that does not settle: the pass's later updates go out, and so do the tokens after it in a batch", async () => {
    const notified: Notified[] = [];
    const { provider, state } = hangingOnce(notified);
    const h = harness({ providers: [provider] });
    const other = String(BigInt(TOKEN_ID) + 1n);
    await issuePassTo(h, newSigner());
    await issuePassTo(h, newSigner(), other);
    let done = false;
    const batch = h.issuer.onPassUpdate(TOKEN_ID, other).then(() => (done = true));
    await eventually(() => !state.hang);
    await settle();
    await advance(h, 29_000);
    expect(done).toBe(false);
    await advance(h, 1000);
    await batch;
    expect(h.errors.map(String)).toEqual(["Error: the push did not settle within 30 s"]);
    // The token after the stuck one was rendered and pushed.
    expect(pushed(notified).map((c) => c.description)).toEqual([`live`]);
    expect(h.shown.renders.map((r) => r.token.tokenId)).toContain(other);
    // What the stuck pass's copies show is not known: nothing is remembered as pushed.
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(notified).map(stateOf)).toEqual(["a", "b"]);
  });

  it("gives up a render that does not settle, and leaves the pass owed", async () => {
    const shown: Shown = { state: "a", renders: [] };
    let hangs = true;
    let hung = 0;
    const h = buildHarness({ render: (ctx) => (hangs ? new Promise<PassContent>(() => void hung++) : rendering(shown)(ctx)) });
    hangs = false;
    await issuePassTo(h, newSigner());
    hangs = true;
    const first = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => hung === 1);
    await advance(h, 30_000);
    await first;
    expect(h.errors.map(String)).toEqual(["Error: the render did not settle within 30 s"]);
    // Owed again, and the turn it had is given back.
    expect((await owedMarks(h.issuer.stores)).map((m) => [kindOf(m), triesOf(m)])).toEqual([["s", 1]]);
    hangs = false;
    shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["b"]);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
  });

  it("updatesSettled resolves though the push of a put-off update never settles", async () => {
    const notified: Notified[] = [];
    const { provider, state } = hangingOnce(notified);
    state.hang = false;
    const h = harness({ providers: [provider] });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    state.hang = true;
    await advance(h, INTERVAL_MS);
    await eventually(() => !state.hang);
    await settle();
    let settled = false;
    const waiting = h.issuer.updatesSettled().then(() => (settled = true));
    await advance(h, 29_000);
    expect(settled).toBe(false);
    await advance(h, 1000);
    await waiting;
    expect(settled).toBe(true);
  });
});

describe("the rate per pass: the two switches, and a store that does not keep the record whole", () => {
  it("pushUnchanged keeps the rate and pushes every render", async () => {
    const h = harness({ updateRate: { pushUnchanged: true } });
    expect(h.issuer.config.updateRate).toEqual({ intervalSeconds: 10, pushUnchanged: true, pushUnchangedAfterSeconds: 3600, timeoutSeconds: 30 });
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    for (let i = 0; i < 5; i++) await h.issuer.onPassUpdate(TOKEN_ID);
    expect(h.shown.renders).toHaveLength(1);
    await pass(h, INTERVAL_MS);
    await pass(h, INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    // Three renders of the same content, and three pushes.
    expect(h.shown.renders).toHaveLength(3);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "a", "a"]);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    expect(() => harness({ updateRate: { pushUnchanged: "yes" as unknown as boolean } })).toThrow(IssuerConfigError);
  });

  it("refuses an interval longer than a day", () => {
    expect(MAX_UPDATE_INTERVAL_SECONDS).toBe(86_400);
    expect(harness({ updateRate: { intervalSeconds: 86_400 } }).issuer.config.updateRate).toMatchObject({ intervalSeconds: 86_400 });
    expect(() => harness({ updateRate: { intervalSeconds: 86_401 } })).toThrow(/at most 86400/);
    // 2^31 ms and more is what a timer cannot hold.
    expect(() => harness({ updateRate: { intervalSeconds: 2_200_000 } })).toThrow(IssuerConfigError);
  });

  it("with the rate switched off, what it kept goes at the pass's next update", async () => {
    const s = onOneStore();
    const on = s.instance();
    await issuePassTo(on, newSigner());
    await on.issuer.onPassUpdate(TOKEN_ID);
    await on.issuer.onPassUpdate(TOKEN_ID);
    const kept = (await s.stores.passes.get(TOKEN_ID))!;
    expect([kept.renderedAt, kept.pushedDigest, kept.pushedAt].every((v) => v !== undefined)).toBe(true);
    // A deploy with the rate off, then one with it on again.
    const off = s.instance({ updateRate: false });
    await off.issuer.onPassUpdate(TOKEN_ID);
    const after = (await s.stores.passes.get(TOKEN_ID))!;
    expect([after.renderedAt, after.pushedDigest, after.pushedAt]).toEqual([undefined, undefined, undefined]);
    // With no rate nothing is swept. The mark of the signal that was put
    // off before is answered once when the rate is kept again.
    expect(await off.issuer.sendOwed()).toEqual({ made: 0, left: 0 });
    expect(await s.instance().issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(await owedMarks(s.stores)).toEqual([]);
  });

  it("a store that keeps only the members it knows: every signal is rendered and pushed, and the operator is told once", async () => {
    const inner = memoryStores();
    const warnings: string[] = [];
    const passes = {
      ...inner.passes,
      replace: undefined,
      async put(record: PassRecord) {
        // What a table with the columns of 0.5.3 would write.
        const { renderedAt: _r, pushedDigest: _d, pushedAt: _a, ...known } = record;
        return inner.passes.put(known as PassRecord);
      },
    };
    const h = harness({ stores: { ...inner, passes }, onWarning: (w) => warnings.push(w) });
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    for (const state of ["1", "2", "3"]) {
      h.shown.state = state;
      await h.issuer.onPassUpdate(TOKEN_ID);
      await h.issuer.onPassUpdate(TOKEN_ID);
    }
    // No rate, and no update lost: the newest state is on the pass at once.
    expect(h.shown.renders).toHaveLength(6);
    expect(pushed(h.notified).map(stateOf)).toEqual(["1", "1", "2", "2", "3", "3"]);
    expect(warnings.filter((w) => /did not hand back PassRecord\.renderedAt/.test(w))).toHaveLength(1);
  });

  it("does not blame the store for a stamp that other instances wrote over, up to three times in a row: it is written again, and the rate is kept", async () => {
    for (const overwrites of [1, 2, 3]) {
      const inner = memoryStores();
      const warnings: string[] = [];
      // Each of the first writes of a stamp is followed at once by another
      // instance's write of the whole record, as that instance read it
      // before any stamp: a card's first moments, with signals on several
      // instances.
      let left = overwrites;
      const passes = {
        ...inner.passes,
        replace: undefined,
        async put(record: PassRecord) {
          await inner.passes.put(record);
          if (left === 0 || record.renderedAt === undefined) return;
          left--;
          const { renderedAt: _r, ...older } = record;
          await inner.passes.put(older as PassRecord);
        },
      };
      const h = harness({ stores: { ...inner, passes }, onWarning: (w) => warnings.push(w) });
      await issuePassTo(h, newSigner());
      h.shown.renders.length = 0;
      await h.issuer.onPassUpdate(TOKEN_ID);
      expect((await inner.passes.get(TOKEN_ID))!.renderedAt, String(overwrites)).toBeDefined();
      h.shown.state = "b";
      await h.issuer.onPassUpdate(TOKEN_ID);
      // The second signal was put off: the rate is kept, and nobody was told otherwise.
      expect(h.shown.renders, String(overwrites)).toHaveLength(1);
      // (But for the one every store without `replace` is told at startup.)
      expect(warnings.filter((w) => !w.includes("has no replace")), String(overwrites)).toEqual([]);
      expect(warnings, String(overwrites)).toHaveLength(1);
      await pass(h, INTERVAL_MS);
      expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    }
  });
});

describe("the rate per pass: what a pass is owed is not in its record, so no write of a record takes it off", () => {
  /// Two instances on one store. The first one's last write of an update
  ///  (the record, with the digest) can be held in flight, as a slow round
  ///  trip would hold it.
  function withSlowWriter() {
    const s = onOneStore();
    s.shown.state = "1";
    const held = { writes: 0, hold: null as Promise<void> | null, release: () => {} };
    const slow: IssuerStores = {
      ...s.stores,
      passes: onWrite(s.stores.passes, async (record) => {
        if (held.hold && record.pushedDigest !== undefined) {
          held.writes++;
          await held.hold;
        }
      }),
    };
    const warnings: string[] = [];
    const onWarning = (w: string) => void warnings.push(w);
    return { ...s, held, warnings, a: s.instance({ stores: slow, onWarning }), b: s.instance({ onWarning }), onWarning };
  }

  for (const by of ["timer", "sweep"] as const) {
    both(`a whole record that another instance writes late takes nothing off what the pass is owed: the ${by} makes the update`, async () => {
      const t = withSlowWriter();
      await issuePassTo(t.a, newSigner());
      t.held.hold = new Promise((resolve) => (t.held.release = resolve));
      // Signal 1 reaches A: rendered ("1"), pushed, and A's write of the digest is on its way.
      const first = t.a.issuer.onPassUpdate(TOKEN_ID);
      await eventually(() => t.held.writes === 1);
      expect(pushed(t.notified).map(stateOf)).toEqual(["1"]);
      // The state changes and signal 2 reaches B inside the interval: put off.
      t.shown.state = "2";
      await t.b.issuer.onPassUpdate(TOKEN_ID);
      // A's write lands: the whole record, as A read it before B's signal.
      t.held.release();
      t.held.hold = null;
      await first;
      // B's mark is not in the record, and is there still; A's own is gone with its update.
      expect((await owedMarks(t.stores)).map(kindOf)).toEqual(["s"]);
      if (by === "timer") {
        t.clock.advance(INTERVAL_MS);
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        await allSettled(t.clock, t.a.issuer, t.b.issuer);
      } else {
        // B is gone, and its timer with it. The sweep runs on a third instance.
        t.clock.advance(INTERVAL_MS);
        expect(await t.instance({ onWarning: t.onWarning }).issuer.sendOwed()).toEqual({ made: 1, left: 0 });
      }
      expect(pushed(t.notified).map(stateOf)).toEqual(["1", "2"]);
      expect(await owedMarks(t.stores)).toEqual([]);
      expect(t.warnings.filter((w) => /PassRecord|owed ledger/.test(w))).toEqual([]);
    });
  }

  both("ERC-1155: a transfer log from a block the account did not hold at replaces its acquisition URLs and leaves what the pass is owed", async () => {
    class Chain extends FakeChain1155 {
      emptyAt = new Set<string>();
      override async balanceOf(token: TokenRef, account: Address, blockNumber?: bigint): Promise<bigint> {
        if (blockNumber !== undefined && this.emptyAt.has(`${blockNumber}`)) {
          this.reads++;
          return 0n;
        }
        return super.balanceOf(token, account);
      }
    }
    const chain = new Chain();
    const h = harness({ standard: "erc1155", chain, ...signedOnly });
    const [alice, bob] = [newSigner(), newSigner()];
    chain.setBalance(ID, alice.address, 1n);
    expect((await claim(h, alice, ID)).res.status).toBe(200);
    const key = `${ID}:${alice.address.toLowerCase()}`;
    await h.issuer.onPassUpdate(ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    await advance(h, 1000);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(ID);
    expect((await owedMarks(h.issuer.stores, key)).map(kindOf)).toEqual(["s"]);
    const before = (await h.issuer.stores.passes.get(key))!;
    // A log from block 50, at which the account held nothing; it holds again now.
    chain.emptyAt.add("50");
    expect(await h.issuer.onTransfer(ID, alice.address, bob.address, 50n)).toBe(true);
    const after = (await h.issuer.stores.passes.get(key))!;
    // The same card, still issued and live, with new URLs: and still owed its update.
    expect([after.serial, after.lastIssuedTo, after.dark]).toEqual([before.serial, before.lastIssuedTo, undefined]);
    expect(after.downloads).not.toEqual(before.downloads);
    expect((await owedMarks(h.issuer.stores, key)).map(kindOf)).toEqual(["s"]);
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    expect(await owedMarks(h.issuer.stores, key)).toEqual([]);
  });

  it("kvStores: an owe that fails tells the signal's caller, a signal sent again marks the pass, and the sweep makes the update", async () => {
    const clock = createClock();
    const kv = memoryKv({ now: clock.now });
    let failAdd = false;
    const flaky: KeyValueStore = {
      ...kv,
      async setAdd(key: string, member: string) {
        // The collection's set, which is what the sweep reads.
        if (failAdd && key.endsWith(":owed")) {
          failAdd = false;
          throw new Error("ECONNRESET");
        }
        return kv.setAdd!(key, member);
      },
    };
    const stores = kvStores(flaky, { chainId: 1, contract: CONTRACT });
    const chain = new FakeChain();
    chain.clock = clock.now;
    const shown: Shown = { state: "a", renders: [] };
    const notified: Notified[] = [];
    const instance = () => ({ ...buildHarness({ stores, chain, now: clock.now, render: rendering(shown), providers: fakeProviders(notified) }), chain, clock });
    const [h1, h2] = [instance(), instance()];
    await issuePassTo(h1, newSigner());
    await h1.issuer.onPassUpdate(TOKEN_ID);
    clock.advance(1000);
    shown.state = "b";
    failAdd = true;
    await expect(h1.issuer.onPassUpdate(TOKEN_ID)).rejects.toThrow("ECONNRESET");
    expect(await stores.passes.owed!()).toEqual([]);
    // The sender sends the signal again (a webhook redelivery): marked, and listed for the sweep.
    await h1.issuer.onPassUpdate(TOKEN_ID);
    expect((await stores.passes.owed!()).map((owed) => owed.key)).toEqual([TOKEN_ID]);
    // The function that took it is gone (its timer never runs); the sweep runs elsewhere.
    clock.advance(INTERVAL_MS);
    expect(await h2.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(notified).map(stateOf)).toEqual(["a", "b"]);
    // Nothing is left in either set, the mark of the call that failed included.
    expect(await stores.passes.owed!()).toEqual([]);
    expect(await stores.passes.owedMarks!(TOKEN_ID)).toEqual([]);
  });

  it("kvStores: a mark that a call cut short left in only one of its two sets loses no update, and does not stay", async () => {
    const s = onOneStore();
    const a = s.instance();
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    const { serial } = (await s.stores.passes.get(TOKEN_ID))!;
    const ns = kvKeyNamespace({ chainId: 1, contract: CONTRACT });
    // In the collection's set alone: the sweep finds it, makes the update, and takes it out.
    s.shown.state = "b";
    await s.kv.setAdd!(`${ns}owed`, `${TOKEN_ID}|${serial}.s.0.0.cutshort`);
    expect(await owedMarks(s.stores)).toEqual([]);
    s.clock.advance(INTERVAL_MS);
    expect(await s.instance().issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(s.notified).map(stateOf)).toEqual(["a", "b"]);
    expect(await s.kv.setMembers!(`${ns}owed`)).toEqual([]);
    // Under the pass's key alone: the sweep does not see it, and the pass's next update takes it out.
    await s.kv.setAdd!(`${ns}owed:${TOKEN_ID}`, `${serial}.s.0.0.cutshort`);
    s.clock.advance(INTERVAL_MS);
    expect(await s.instance().issuer.sendOwed()).toEqual({ made: 0, left: 0 });
    await a.issuer.onPassUpdate(TOKEN_ID);
    expect(await owedMarks(s.stores)).toEqual([]);
  });

  it("removes a mark it cannot read, and the mark of a card that is gone, without an update", async () => {
    const s = onOneStore();
    const a = s.instance();
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    await s.stores.passes.owe!(TOKEN_ID, "not a mark of this version");
    await s.stores.passes.owe!(TOKEN_ID, "anEarlierSerial.s.0.0.abc");
    s.clock.advance(INTERVAL_MS);
    const renders = s.shown.renders.length;
    const reads = s.chain.reads;
    expect(await s.instance().issuer.sendOwed()).toEqual({ made: 0, left: 0 });
    expect(await s.stores.passes.owed!()).toEqual([]);
    expect([s.shown.renders.length, s.chain.reads]).toEqual([renders, reads]);
  });
});

describe("the rate per pass: one instance has a pass's turn at a time", () => {
  both("of two instances that find a pass due in one moment, one renders and the other stands back: its signal is answered when the interval ends", async () => {
    const s = onOneStore();
    s.shown.state = "1";
    // Instance A's write of the stamp can be held in flight, so that B reads the record without it.
    const held = { hold: null as Promise<void> | null, release: () => {}, writes: 0 };
    const slow: IssuerStores = {
      ...s.stores,
      passes: onWrite(s.stores.passes, async (record) => {
        if (held.hold && record.renderedAt !== undefined) {
          held.writes++;
          await held.hold;
        }
      }),
    };
    const a = s.instance({ stores: slow });
    const b = s.instance();
    await issuePassTo(a, newSigner());
    s.shown.renders.length = 0;
    held.hold = new Promise((resolve) => (held.release = resolve));
    // A has taken the pass's turn and is writing its stamp.
    const first = a.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => held.writes === 1);
    // B's signal finds no stamp, so the record says the pass is due. A's mark says the turn is taken.
    s.shown.state = "2";
    await b.issuer.onPassUpdate(TOKEN_ID);
    expect(s.shown.renders).toHaveLength(0);
    expect((await owedMarks(s.stores)).map(kindOf).sort()).toEqual(["r", "s"]);
    held.release();
    held.hold = null;
    await first;
    // One render, by A, which read the state after B's signal changed it.
    expect(s.shown.renders).toHaveLength(1);
    expect(pushed(s.notified).map(stateOf)).toEqual(["2"]);
    // B's signal arrived after A took the turn, so A did not answer for it: B does, when the interval ends.
    expect((await owedMarks(s.stores)).map(kindOf)).toEqual(["s"]);
    // B looks again a moment later and finds A through. Its own update is an interval away, and it still waits for it.
    await advance(b, 1000);
    let settled = false;
    void b.issuer.updatesSettled().then(() => (settled = true));
    await settle();
    expect(settled).toBe(false);
    expect(s.shown.renders).toHaveLength(1);
    s.clock.advance(INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    await allSettled(s.clock, a.issuer, b.issuer);
    expect(settled).toBe(true);
    expect(s.shown.renders).toHaveLength(2);
    // The same content: rendered, not pushed.
    expect(pushed(s.notified).map(stateOf)).toEqual(["2"]);
    expect(await owedMarks(s.stores)).toEqual([]);
  });

  it("the sweep on two instances at one moment, with a timer pending on a third: one update, one push, and nothing owed after", async () => {
    const s = onOneStore();
    const [a, b, c] = [s.instance(), s.instance(), s.instance()];
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.clock.advance(1000);
    s.shown.state = "b";
    // Put off on A, whose timer stays pending.
    await a.issuer.onPassUpdate(TOKEN_ID);
    s.clock.advance(INTERVAL_MS);
    s.shown.renders.length = 0;
    const sweeps = await Promise.all([b.issuer.sendOwed(), c.issuer.sendOwed()]);
    // One of the two made it, or each stood back from the other and one makes it a moment later.
    expect(sweeps[0]!.made + sweeps[1]!.made).toBeLessThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    await allSettled(s.clock, a.issuer, b.issuer, c.issuer);
    expect(pushed(s.notified).map(stateOf)).toEqual(["a", "b"]);
    // A's timer found it made: one render in all.
    expect(s.shown.renders).toHaveLength(1);
    expect(await owedMarks(s.stores)).toEqual([]);
    expect(await s.stores.passes.owed!()).toEqual([]);
  });

  it("an instance that stops in the middle of an update for a signal leaves it owed: the sweep makes it once that update's time is up", async () => {
    const s = onOneStore();
    const dying = s.instance({
      providers: [{ format: "google", confirmsPush: true, acquisitionUrl: async () => "https://pay.google.com/gp/v/save/x", notifyUpdate: () => new Promise<void>(() => {}) }],
    });
    await issuePassTo(dying, newSigner());
    s.shown.state = "b";
    // The signal is taken at once, the push begins, and the process is gone.
    void dying.issuer.onPassUpdate(TOKEN_ID);
    await eventually(async () => (await s.stores.passes.get(TOKEN_ID))!.renderedAt !== undefined);
    await settle();
    expect((await owedMarks(s.stores)).map(kindOf)).toEqual(["r"]);
    const b = s.instance();
    // Inside the time an update can take, it is that instance's own, and the pass is owed until then.
    s.clock.advance(INTERVAL_MS);
    expect(await b.issuer.sendOwed()).toEqual({ made: 0, left: 1 });
    expect(pushed(s.notified)).toEqual([]);
    // After it, the update is owed like any other.
    s.clock.advance(90_000);
    expect(await b.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(s.notified).map(stateOf)).toEqual(["b"]);
    expect(await owedMarks(s.stores)).toEqual([]);
  });

  both("a signal's writes of the record keep to the pass's turn in this process: the stamp of one and the updatedAt of the next are both kept", async () => {
    const inner = memoryStores();
    // The write of the stamp can be held in flight.
    let hold: Promise<void> | null = null;
    let held = 0;
    const passes = onWrite(inner.passes, async (record) => {
      if (hold && record.renderedAt !== undefined) {
        held++;
        await hold;
      }
    });
    const h = harness({ stores: { ...inner, passes } });
    await issuePassTo(h, newSigner());
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    // The first signal has the pass's turn and is writing its stamp.
    const first = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => held === 1);
    hold = null;
    // A second signal, a second later, has `updatedAt` to move: it waits its turn.
    h.clock.advance(1000);
    const second = h.issuer.onPassUpdate(TOKEN_ID);
    await settle();
    release();
    await Promise.all([first, second]);
    const record = (await inner.passes.get(TOKEN_ID))!;
    expect(record.renderedAt).toBeDefined();
    expect(record.updatedAt).toBe(Math.floor(h.clock.now() / 1000));
  });

  it("three signals for one pass taken together in one process: one render now, one when the interval ends", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    await Promise.all([h.issuer.onPassUpdate(TOKEN_ID), h.issuer.onPassUpdate(TOKEN_ID), h.issuer.onPassUpdate(TOKEN_ID)]);
    expect(h.shown.renders).toHaveLength(1);
    expect((await owedMarks(h.issuer.stores)).map(kindOf)).toEqual(["s", "s"]);
    await pass(h, INTERVAL_MS);
    expect(h.shown.renders).toHaveLength(2);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
  });

  it("kvStores under ERC-1155: the sweep on another instance finds the owed pass by its id and account, and makes it for that account only", async () => {
    const chain = new FakeChain1155();
    const s = onOneStore({ standard: "erc1155", chain, ...signedOnly });
    chain.clock = s.clock.now;
    const [h1, h2] = [s.instance(), s.instance()];
    const [alice, bob] = [newSigner(), newSigner()];
    for (const who of [alice, bob]) {
      chain.setBalance(ID, who.address, 1n);
      expect((await claim(h1, who, ID)).res.status).toBe(200);
    }
    await h1.issuer.onPassUpdate(ID);
    s.clock.advance(INTERVAL_MS + 1000);
    // Only alice's pass is updated again (a transfer that names her), and then put off.
    await h1.issuer.onTransfer(ID, alice.address, newSigner().address);
    s.clock.advance(1000);
    s.shown.state = "b";
    await h1.issuer.onTransfer(ID, alice.address, newSigner().address);
    const key = `${ID}:${alice.address.toLowerCase()}`;
    expect((await s.stores.passes.owed!()).map((owed) => owed.key)).toEqual([key]);
    s.clock.advance(INTERVAL_MS);
    const before = s.notified.length;
    expect(await h2.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(
      s.notified
        .slice(before)
        .filter((n) => n.format === "google")
        .map((n) => [n.ctx.owner, stateOf(n.ctx.content)]),
    ).toEqual([[alice.address, "b"]]);
    expect(await s.stores.passes.owed!()).toEqual([]);
  });

  it("the clock going backwards holds a pass one interval and no longer, and leaves nothing owed", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    // An hour back.
    h.clock.advance(-3_600_000);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, INTERVAL_MS - 1);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    await advance(h, 1001);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    // Owed, and then the clock steps back before the timer runs.
    await advance(h, INTERVAL_MS);
    h.shown.state = "c";
    await h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, 1000);
    h.shown.state = "d";
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.clock.advance(-3_600_000);
    await advance(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b", "c"]);
    await advance(h, INTERVAL_MS + 1000);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b", "c", "d"]);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
  });
});

describe("the rate per pass: a push that did not land is sent again, and not for ever", () => {
  /// A provider that refuses its next `refuse` pushes.
  function refusing() {
    const notified: Notified[] = [];
    const [google] = fakeProviders(notified) as [IssuerProvider];
    const state = { refuse: 0 };
    const provider: IssuerProvider = {
      ...google,
      async notifyUpdate(ctx: PassContext) {
        if (state.refuse > 0) {
          state.refuse--;
          throw new Error("503 from the platform");
        }
        return google.notifyUpdate!(ctx);
      },
    };
    return { provider, notified, state };
  }

  for (const by of ["timer", "sweep"] as const) {
    it(`the refused push of an update that was put off leaves the pass owed: the ${by} sends it again`, async () => {
      const { provider, notified, state } = refusing();
      const h = harness({ providers: [provider] });
      await issuePassTo(h, newSigner());
      await h.issuer.onPassUpdate(TOKEN_ID);
      await advance(h, 1000);
      h.shown.state = "b";
      await h.issuer.onPassUpdate(TOKEN_ID);
      state.refuse = 1;
      await pass(h, INTERVAL_MS - 1000);
      expect(h.errors.map(String)).toEqual(["Error: 503 from the platform"]);
      expect(pushed(notified).map(stateOf)).toEqual(["a"]);
      // Owed still: the mark of the signal gave way to one that counts the try.
      expect((await owedMarks(h.issuer.stores)).map((m) => [kindOf(m), triesOf(m)])).toEqual([["s", 1]]);
      if (by === "timer") {
        await advance(h, INTERVAL_MS);
        await eventually(() => pushed(notified).length === 2);
      } else {
        // Not before its back off has ended, however often the sweep runs.
        h.clock.advance(INTERVAL_MS - 1000);
        expect(await h.issuer.sendOwed()).toEqual({ made: 0, left: 1 });
        h.clock.advance(1000);
        expect(await h.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
      }
      expect(pushed(notified).map(stateOf)).toEqual(["a", "b"]);
      await eventually(async () => (await owedMarks(h.issuer.stores)).length === 0);
      expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeDefined();
    });
  }

  it("a push that is refused again waits twice as long for its next try, and a signal that arrives meanwhile does not start the count again", async () => {
    const { provider, notified, state } = refusing();
    const h = harness({ providers: [provider] });
    await issuePassTo(h, newSigner());
    state.refuse = 3;
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await owedMarks(h.issuer.stores)).map(triesOf)).toEqual([1]);
    await advance(h, INTERVAL_MS);
    await eventually(() => h.errors.length === 2);
    await eventually(async () => (await owedMarks(h.issuer.stores)).map(triesOf).join() === "2");
    // Its next try is two intervals on. A signal meanwhile is put off beside the mark that counts...
    await advance(h, 5000);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await owedMarks(h.issuer.stores)).map(triesOf).sort()).toEqual([0, 2]);
    expect(h.errors).toHaveLength(2);
    // ...and is answered when the pass's interval ends, by a try like any other: the third.
    await advance(h, 5000);
    await eventually(() => h.errors.length === 3);
    await eventually(async () => (await owedMarks(h.issuer.stores)).map(triesOf).join() === "3");
    expect(pushed(notified)).toEqual([]);
    // The fourth, four intervals after the third and not a moment before, is taken.
    await advance(h, 4 * INTERVAL_MS - 1);
    expect(h.shown.renders.filter((r) => !r.superseded)).toHaveLength(4);
    await advance(h, 1);
    await eventually(() => pushed(notified).length === 1);
    await eventually(async () => (await owedMarks(h.issuer.stores)).length === 0);
  });

  it("a render that throws every time is given up after ten tries, whether the timer or the sweep makes them, and is in the ledger no more", async () => {
    let renders = 0;
    let throws = false;
    const s = onOneStore({
      render: (ctx) => {
        renders++;
        if (throws) throw new Error("render bug");
        return { serial: ctx.serial, organizationName: "Example", description: "live", title: "Pet" };
      },
    });
    const a = s.instance();
    await issuePassTo(a, newSigner());
    throws = true;
    renders = 0;
    // The signal's own render is the first try. Its process is gone after it: the sweep makes the rest.
    await a.issuer.onPassUpdate(TOKEN_ID);
    const sweeper = s.instance();
    const sweeps: Array<{ made: number; left: number }> = [];
    // A sweep every minute, for three hours.
    for (let minute = 0; minute < 180; minute++) {
      s.clock.advance(60_000);
      sweeps.push(await sweeper.issuer.sendOwed());
    }
    expect(renders).toBe(10);
    expect(a.errors.concat(sweeper.errors).map(String).filter((e) => /given up after 10 tries/.test(e))).toHaveLength(1);
    expect(await s.stores.passes.owed!()).toEqual([]);
    // Once it is given up the sweep has nothing to do.
    expect(sweeps.at(-1)).toEqual({ made: 0, left: 0 });
    expect(sweeps.filter((sweep) => sweep.left === 1).length).toBeGreaterThan(0);
  });

  it("waits an hour at most between two tries, whatever the interval", async () => {
    const { provider, notified, state } = refusing();
    const h = harness({ providers: [provider], updateRate: { intervalSeconds: 1800 } });
    await issuePassTo(h, newSigner());
    state.refuse = 3;
    await h.issuer.onPassUpdate(TOKEN_ID);
    // The second try after one interval, the third after two: an hour.
    await advance(h, 1_800_000);
    await eventually(() => h.errors.length === 2);
    await advance(h, 3_600_000);
    await eventually(() => h.errors.length === 3);
    // The fourth after an hour again, not after four intervals.
    await advance(h, 3_599_000);
    expect(pushed(notified)).toEqual([]);
    await advance(h, 1000);
    await eventually(() => pushed(notified).length === 1);
  });

  it("the sweep writes nothing for a pass that is not due: neither inside its interval nor inside the back off of a try that failed", async () => {
    const { stores, counts, reset } = countingStores();
    const { provider, notified, state } = refusing();
    const h = harness({ stores, providers: [provider] });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.clock.advance(1000);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    // Inside the interval: one read of the record, and that is all.
    reset();
    expect(await h.issuer.sendOwed()).toEqual({ made: 0, left: 1 });
    expect(counts).toEqual({ gets: 1, puts: 0, owes: 0, settles: 0, lists: 0 });
    // The interval ends, and the push is refused twice: the third try is twenty seconds after the second.
    state.refuse = 2;
    h.clock.advance(INTERVAL_MS - 1000);
    expect(await h.issuer.sendOwed()).toEqual({ made: 0, left: 1 });
    h.clock.advance(INTERVAL_MS);
    expect(await h.issuer.sendOwed()).toEqual({ made: 0, left: 1 });
    expect((await owedMarks(stores)).map(triesOf)).toEqual([2]);
    // Fifteen seconds on, the pass's interval has ended and its back off has not.
    h.clock.advance(15_000);
    reset();
    expect(await h.issuer.sendOwed()).toEqual({ made: 0, left: 1 });
    expect(counts).toEqual({ gets: 1, puts: 0, owes: 0, settles: 0, lists: 0 });
    h.clock.advance(5000);
    expect(await h.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(notified).map(stateOf)).toEqual(["a", "b"]);
  });

  it("a try that is due sooner than the timer that is set takes the timer over", async () => {
    const { provider, notified, state } = refusing();
    const h = harness({ providers: [provider] });
    await issuePassTo(h, newSigner());
    // Three refusals: the timer is set for the fourth try, forty seconds after the third.
    state.refuse = 3;
    await h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, INTERVAL_MS);
    await eventually(() => h.errors.length === 2);
    await advance(h, 2 * INTERVAL_MS);
    await eventually(() => h.errors.length === 3);
    await eventually(async () => (await owedMarks(h.issuer.stores)).map(triesOf).join() === "3");
    // Fifteen seconds on a signal's own update is taken: nothing is owed, and that timer is still set.
    await advance(h, 15_000);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(notified).map(stateOf)).toEqual(["a"]);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    // Eleven seconds on a signal's update is refused: its next try is ten seconds away, before that timer.
    await advance(h, 11_000);
    h.shown.state = "b";
    state.refuse = 1;
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect((await owedMarks(h.issuer.stores)).map(triesOf)).toEqual([1]);
    await advance(h, 9_999);
    expect(pushed(notified).map(stateOf)).toEqual(["a"]);
    await advance(h, 1);
    await eventually(() => pushed(notified).length === 2);
    expect(pushed(notified).map(stateOf)).toEqual(["a", "b"]);
  });
});

describe("the rate per pass: what is taken for pushed", () => {
  it("a push given up at the limit that lands late, after a newer one: nothing is taken for pushed any more, and the pass is pushed once more", async () => {
    const card: string[] = [];
    let hangNext = false;
    let land = () => {};
    const provider: IssuerProvider = {
      format: "google",
      confirmsPush: true,
      async acquisitionUrl() {
        return "https://pay.google.com/gp/v/save/x";
      },
      notifyUpdate(ctx: PassContext) {
        const state = String(stateOf(ctx.content));
        if (!hangNext) {
          card.push(state);
          return Promise.resolve();
        }
        hangNext = false;
        return new Promise<void>((resolve) => {
          land = () => {
            card.push(state);
            resolve();
          };
        });
      },
    };
    const h = harness({ providers: [provider] });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    await pass(h, INTERVAL_MS);
    h.shown.state = "b";
    hangNext = true;
    const stuck = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => !hangNext);
    await advance(h, 30_000);
    await stuck;
    expect(h.errors.map(String)).toEqual(["Error: the push did not settle within 30 s"]);
    h.shown.state = "c";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(card).toEqual(["a", "c"]);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeDefined();
    // The timer of the push that was given up runs, finds the update made, and is done.
    await advance(h, INTERVAL_MS);
    expect(vi.getTimerCount()).toBe(0);
    // The write that was given up lands now, over "c".
    land();
    await eventually(async () => (await owedMarks(h.issuer.stores)).length === 1);
    expect(card).toEqual(["a", "c", "b"]);
    const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect([record.pushedDigest, record.pushedAt]).toEqual([undefined, undefined]);
    // The state is still "c": it is pushed again, with no signal.
    await advance(h, INTERVAL_MS);
    await eventually(() => card.length === 4);
    expect(card.at(-1)).toBe("c");
    await eventually(async () => (await owedMarks(h.issuer.stores)).length === 0);
  });

  it("takes nothing for pushed beside a provider that does not say when a push did not land: every update is pushed, and the operator is told once", async () => {
    const card: string[] = [];
    let up = true;
    // A provider written before `confirmsPush`: "a push failure never fails the caller".
    const old: IssuerProvider = {
      format: "apple",
      async passFile(ctx: PassContext) {
        return { body: new TextEncoder().encode(ctx.content.serial), contentType: "application/vnd.apple.pkpass" };
      },
      async notifyUpdate(ctx: PassContext) {
        if (up) card.push(String(stateOf(ctx.content)));
      },
    };
    const warnings: string[] = [];
    const h = harness({ providers: [old], onWarning: (w) => warnings.push(w) });
    expect(warnings.filter((w) => /"apple" does not set confirmsPush/.test(w))).toHaveLength(1);
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    await pass(h, INTERVAL_MS);
    h.shown.state = "b";
    up = false;
    await h.issuer.onPassUpdate(TOKEN_ID);
    up = true;
    await pass(h, INTERVAL_MS);
    // The push of "b" was lost and nobody was told. The next signal sends it all the same.
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(card).toEqual(["a", "b"]);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    // The rate is kept all the same.
    h.shown.renders.length = 0;
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(h.shown.renders).toHaveLength(0);
    // Beside a provider that does say, one that does not is enough; and the issuer told to push everything is not warned.
    const more: string[] = [];
    harness({ providers: [fakeProviders([])[0]!, old], onWarning: (w) => more.push(w) });
    harness({ providers: [old], updateRate: { pushUnchanged: true }, onWarning: (w) => more.push(w) });
    harness({ providers: [old], updateRate: false, onWarning: (w) => more.push(w) });
    harness({ onWarning: (w) => more.push(w) });
    expect(more.filter((w) => /confirmsPush/.test(w))).toHaveLength(1);
  });

  it("believes the digest of the last push for an hour: after it, unchanged content is pushed once more", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    const pushedAt = (await h.issuer.stores.passes.get(TOKEN_ID))!.pushedAt!;
    expect(pushedAt).toBe(Math.floor(h.clock.now() / 1000));
    // A second short of the hour: unchanged, not pushed.
    await pass(h, 3_599_000);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified)).toHaveLength(1);
    // The hour is up: the next update is pushed whatever it renders, and the hour starts again.
    await pass(h, INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "a"]);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedAt).toBe(pushedAt + 3609);
    await pass(h, INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified)).toHaveLength(2);
  });

  it("takes how long the digest is believed, from a second to a day", async () => {
    const h = harness({ updateRate: { pushUnchangedAfterSeconds: 60 } });
    await issuePassTo(h, newSigner());
    for (let i = 0; i < 13; i++) {
      await h.issuer.onPassUpdate(TOKEN_ID);
      await pass(h, INTERVAL_MS);
    }
    // Thirteen signals over two minutes, ten seconds apart: pushed at 0, 60 and 120 seconds.
    expect(pushed(h.notified)).toHaveLength(3);
    expect(harness({ updateRate: { pushUnchangedAfterSeconds: 86_400 } }).issuer.config.updateRate).toMatchObject({ pushUnchangedAfterSeconds: 86_400 });
    for (const pushUnchangedAfterSeconds of [0, -1, 1.5, 86_401]) expect(() => harness({ updateRate: { pushUnchangedAfterSeconds } }), String(pushUnchangedAfterSeconds)).toThrow(IssuerConfigError);
  });

  it("with pushUnchanged, a manifest or a pass file handed out is not compared with anything", async () => {
    let asked = 0;
    const notified: Notified[] = [];
    const providers = fakeProviders(notified).map((p) => ({ ...p, pushInputs: () => void asked++ }));
    for (const updateRate of [{ pushUnchanged: true }, {}] as const) {
      asked = 0;
      const h = harness({ providers, updateRate });
      const owner = newSigner();
      await issuePassTo(h, owner);
      await claim(h, owner);
      // The comparison is what asks a provider for its push inputs.
      expect(asked > 0, JSON.stringify(updateRate)).toBe(updateRate.pushUnchanged !== true);
    }
  });
});

describe("the rate per pass: a read that never settles, and the limit an integrator sets", () => {
  class Hanging extends FakeChain {
    hang: string | null = null;
    override async ownerOf(token: TokenRef): Promise<Address | null> {
      if (this.hang === token.tokenId) return new Promise<Address | null>(() => {});
      return super.ownerOf(token);
    }
  }

  it("gives up a fresh read that does not settle: the passes behind it are made when the limit is up, and its own update is tried again later", async () => {
    const chain = new Hanging();
    const h = { ...harness({ chain }), chain };
    chain.clock = h.clock.now;
    const other = String(BigInt(TOKEN_ID) + 1n);
    await issuePassTo(h, newSigner());
    await issuePassTo(h, newSigner(), other);
    await h.issuer.onPassUpdate(TOKEN_ID, other);
    await advance(h, 1000);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID, other);
    chain.hang = TOKEN_ID;
    const statesOf = (id: string) => h.notified.filter((n) => n.format === "google" && n.ctx.token.tokenId === id).map((n) => stateOf(n.ctx.content));
    // Both fall due together. The first one's read hangs.
    await advance(h, INTERVAL_MS - 1000);
    await advance(h, 29_000);
    expect(statesOf(other)).toEqual(["a"]);
    expect(h.errors).toEqual([]);
    await advance(h, 1000);
    await eventually(() => statesOf(other).length === 2);
    expect(statesOf(other)).toEqual(["a", "b"]);
    expect(h.errors.map(String)).toEqual(["Error: the read did not settle within 30 s"]);
    // The pass whose read hung is owed still, with the try counted, and is made when the chain answers.
    expect((await owedMarks(h.issuer.stores)).map((m) => [kindOf(m), triesOf(m)])).toEqual([["s", 1]]);
    chain.hang = null;
    await advance(h, INTERVAL_MS);
    await eventually(() => statesOf(TOKEN_ID).length === 2);
    expect(statesOf(TOKEN_ID)).toEqual(["a", "b"]);
    // And this process goes on making the updates it puts off.
    await advance(h, INTERVAL_MS);
    h.shown.state = "c";
    await h.issuer.onPassUpdate(other);
    await advance(h, 1000);
    h.shown.state = "d";
    await h.issuer.onPassUpdate(other);
    await pass(h, INTERVAL_MS);
    expect(statesOf(other)).toEqual(["a", "b", "c", "d"]);
  });

  it("a read given up at its limit that settles later is not rendered: its turn was handed on, and the try after it makes the update", async () => {
    class Late extends FakeChain {
      delayNext = 0;
      override async ownerOf(token: TokenRef): Promise<Address | null> {
        const delay = this.delayNext;
        this.delayNext = 0;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        return super.ownerOf(token);
      }
    }
    const chain = new Late();
    const h = { ...harness({ chain }), chain };
    chain.clock = h.clock.now;
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, 1000);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.renders.length = 0;
    // The try when the interval ends: its read takes 35 s, five more than its limit.
    chain.delayNext = 35_000;
    await advance(h, INTERVAL_MS - 1000);
    await advance(h, 30_000);
    expect(h.errors.map(String)).toEqual(["Error: the read did not settle within 30 s"]);
    // The read settles now: nothing is rendered for it.
    await advance(h, 5_000);
    expect(h.shown.renders).toHaveLength(0);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    // The try after it, an interval after the one that was given up, makes the update.
    await advance(h, INTERVAL_MS);
    await eventually(() => pushed(h.notified).length === 2);
    expect(h.shown.renders).toHaveLength(1);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
  });

  it("the sweep starts from another pass each run, so one that runs to its limit is not ahead of the same passes every time", async () => {
    const order: string[] = [];
    const s = onOneStore({ render: (ctx) => ({ serial: ctx.serial, organizationName: "Example", description: "live", title: `Pet ${order.push(ctx.token.tokenId)}` }) });
    const a = s.instance();
    const owner = newSigner();
    for (const id of ["1", "2", "3"]) await issuePassTo(a, owner, id);
    const random = vi.spyOn(Math, "random");
    try {
      for (const [at, expected] of [
        [0, ["1", "2", "3"]],
        [0.4, ["2", "3", "1"]],
        [0.99, ["3", "1", "2"]],
      ] as const) {
        s.clock.advance(INTERVAL_MS);
        await a.issuer.onPassUpdate(1, 3);
        s.clock.advance(1000);
        await a.issuer.onPassUpdate(1, 3);
        s.clock.advance(INTERVAL_MS);
        // The store lists them in the order they were marked.
        expect((await s.stores.passes.owed!()).map((owed) => owed.key)).toEqual(["1", "2", "3"]);
        order.length = 0;
        random.mockReturnValue(at);
        expect(await s.instance().issuer.sendOwed()).toEqual({ made: 3, left: 0 });
        random.mockReset();
        expect(order, String(at)).toEqual(expected);
      }
    } finally {
      random.mockRestore();
    }
  });

  it("takes the limit of a read, a render and a push from the configuration", async () => {
    const shown: Shown = { state: "a", renders: [] };
    let slow = 0;
    let begun = 0;
    const h = buildHarness({
      updateRate: { timeoutSeconds: 120 },
      render: async (ctx) => {
        // Art made on demand: slower than the default limit.
        if (slow > 0) {
          begun++;
          await new Promise((resolve) => setTimeout(resolve, slow));
        }
        return rendering(shown)(ctx);
      },
    });
    expect(h.issuer.config.updateRate).toMatchObject({ timeoutSeconds: 120 });
    await issuePassTo(h, newSigner());
    slow = 100_000;
    const update = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => begun === 1);
    await advance(h, 100_000);
    await update;
    expect(h.errors).toEqual([]);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    // Past the limit it is given up, as under the default.
    slow = 130_000;
    shown.state = "b";
    const late = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => begun === 2);
    await advance(h, 119_999);
    expect(h.errors).toEqual([]);
    await advance(h, 1);
    await late;
    expect(h.errors.map(String)).toEqual(["Error: the render did not settle within 120 s"]);
    for (const timeoutSeconds of [0, -1, 1.5, 601]) expect(() => harness({ updateRate: { timeoutSeconds } }), String(timeoutSeconds)).toThrow(IssuerConfigError);
  });

  it("updatesSettled waits for one try at an update, not for the tries after one that failed", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let throws = false;
    const h = buildHarness({
      now: () => Date.now(),
      render: (ctx) => {
        if (throws) throw new Error("render bug");
        return { serial: ctx.serial, organizationName: "Example", description: "live", title: "Pet" };
      },
    });
    h.chain.clock = () => Date.now();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    await vi.advanceTimersByTimeAsync(1000);
    throws = true;
    // Put off: the try is nine seconds on, and will fail.
    await h.issuer.onPassUpdate(TOKEN_ID);
    const began = Date.now();
    let waited: number | undefined;
    void h.issuer.updatesSettled().then(() => (waited = Date.now() - began));
    for (let i = 0; i < 60 && waited === undefined; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      await settle(3);
    }
    expect(h.errors.map(String)).toEqual(["Error: render bug"]);
    expect(waited).toBeGreaterThanOrEqual(9_000);
    expect(waited).toBeLessThan(12_000);
    // The next try is this process's to make if it lives, and the sweep's if it does not.
    expect((await owedMarks(h.issuer.stores)).map(triesOf)).toEqual([1]);
  });
});

describe("the rate per pass: timers, and what a try costs when there is nothing for it to do", () => {
  it("two instances whose marks land in the same moment each stand back from the other: one of them makes the update a moment later, and there is one render", async () => {
    const s = onOneStore();
    // Each instance's first read of the pass's marks waits until both have
    // reached it: by then each has added its own.
    let reached = 0;
    let open = () => {};
    const both = new Promise<void>((resolve) => (open = resolve));
    const gated = (): IssuerStores => {
      let first = true;
      return {
        ...s.stores,
        passes: {
          ...s.stores.passes,
          async owedMarks(key: string) {
            if (first) {
              first = false;
              if (++reached === 2) open();
              await both;
            }
            return s.stores.passes.owedMarks!(key);
          },
        },
      };
    };
    const a = s.instance({ stores: gated() });
    const b = s.instance({ stores: gated() });
    await issuePassTo(a, newSigner());
    s.shown.renders.length = 0;
    await Promise.all([a.issuer.onPassUpdate(TOKEN_ID), b.issuer.onPassUpdate(TOKEN_ID)]);
    // Neither rendered: each found the other's mark. Both signals are put off.
    expect(s.shown.renders).toHaveLength(0);
    expect((await owedMarks(s.stores)).map(kindOf)).toEqual(["s", "s"]);
    // Each looks again within a second, and not after the same time: one makes the update.
    await allSettled(s.clock, a.issuer, b.issuer);
    expect(s.shown.renders).toHaveLength(1);
    expect(pushed(s.notified).map(stateOf)).toEqual(["a"]);
    expect(await owedMarks(s.stores)).toEqual([]);
  });

  it("a try at an owed update writes nothing while another update has the pass's turn, and costs one read where nothing is owed any more", async () => {
    const { stores, counts, reset } = countingStores();
    const shown: Shown = { state: "1", renders: [] };
    let slow: Promise<void> | undefined;
    const h = buildHarness({
      stores,
      render: async (ctx) => {
        const content = await rendering(shown)(ctx);
        await slow;
        return content;
      },
    });
    await issuePassTo(h, newSigner());
    let finish = () => {};
    slow = new Promise((resolve) => (finish = resolve));
    const first = h.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => shown.renders.length === 2);
    await advance(h, 1000);
    slow = undefined;
    shown.state = "2";
    await h.issuer.onPassUpdate(TOKEN_ID);
    // The interval ends while the first update still has the turn: the timer looks, and looks again.
    reset();
    await advance(h, INTERVAL_MS - 1000);
    await advance(h, 8000);
    expect(counts.lists).toBeGreaterThan(1);
    expect({ ...counts, lists: 0 }).toEqual({ gets: 0, puts: 0, owes: 0, settles: 0, lists: 0 });
    finish();
    await first;
    await allSettled(h.clock, h.issuer);
    expect(pushed(h.notified).map(stateOf)).toEqual(["1", "2"]);
    // A signal's own update answers a mark before the mark's timer runs. (The stamp is in whole seconds, rounded up.)
    await advance(h, INTERVAL_MS + 1000);
    shown.state = "3";
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.clock.advance(1000);
    shown.state = "4";
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.clock.advance(INTERVAL_MS);
    shown.state = "5";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["1", "2", "3", "5"]);
    // The timer then finds nothing owed, for one read of the ledger.
    reset();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    await settle();
    expect(counts).toEqual({ gets: 0, puts: 0, owes: 0, settles: 0, lists: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a timer that finds only a mark it cannot read removes it and is done", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    const [mark] = await owedMarks(h.issuer.stores);
    await h.issuer.stores.passes.settleOwed!(TOKEN_ID, [mark!]);
    await h.issuer.stores.passes.owe!(TOKEN_ID, "a mark of some other version");
    h.shown.renders.length = 0;
    await advance(h, INTERVAL_MS);
    expect(await owedMarks(h.issuer.stores)).toEqual([]);
    expect(h.shown.renders).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a try does not come before the back off of the one that failed has ended, whatever timer runs it, and updatesSettled does not wait for it", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    // Put off: a signal's timer, for the end of the interval.
    await h.issuer.onPassUpdate(TOKEN_ID);
    // Another instance tried the update meanwhile and failed twice: the
    // signal's mark gave way to one that waits forty seconds.
    const [mark] = await owedMarks(h.issuer.stores);
    const serial = mark!.split(".")[0];
    await h.issuer.stores.passes.owe!(TOKEN_ID, `${serial}.s.2.${Math.ceil(h.clock.now() / 1000) + 40}.byhand`);
    await h.issuer.stores.passes.settleOwed!(TOKEN_ID, [mark!]);
    h.shown.renders.length = 0;
    await advance(h, INTERVAL_MS);
    expect(h.shown.renders).toHaveLength(0);
    // The timer looks again when the back off ends, and nobody is kept waiting for that.
    let settled = false;
    void h.issuer.updatesSettled().then(() => (settled = true));
    await settle();
    expect(settled).toBe(true);
    await advance(h, 29_000);
    expect(h.shown.renders).toHaveLength(0);
    await advance(h, 1000);
    await eventually(() => pushed(h.notified).length === 2);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
  });

  it("the timer of a signal that is put off takes over one that only looks again: updatesSettled waits for its update", async () => {
    let renderFails = false;
    const shown: Shown = { state: "a", renders: [] };
    const h = buildHarness({
      render: (ctx) => {
        if (renderFails) throw new Error("render bug");
        return rendering(shown)(ctx);
      },
    });
    await issuePassTo(h, newSigner());
    renderFails = true;
    // Fails: owed again, on a timer nobody waits for.
    await h.issuer.onPassUpdate(TOKEN_ID);
    let early = false;
    void h.issuer.updatesSettled().then(() => (early = true));
    await settle();
    expect(early).toBe(true);
    renderFails = false;
    await advance(h, 1000);
    shown.state = "b";
    // Put off: this update is promised to its caller.
    await h.issuer.onPassUpdate(TOKEN_ID);
    let settled = false;
    void h.issuer.updatesSettled().then(() => (settled = true));
    await settle();
    expect(settled).toBe(false);
    await advance(h, INTERVAL_MS - 1000);
    await eventually(() => settled);
    expect(pushed(h.notified).map(stateOf)).toEqual(["b"]);
  });

  it("the limit of a try's read ends with the read: the render after it has a limit of its own", async () => {
    class Slow extends FakeChain {
      delayNext = 0;
      override async ownerOf(token: TokenRef): Promise<Address | null> {
        const delay = this.delayNext;
        this.delayNext = 0;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        return super.ownerOf(token);
      }
    }
    const chain = new Slow();
    const shown: Shown = { state: "a", renders: [] };
    let slowRender = 0;
    let begun = 0;
    const h = {
      ...buildHarness({
        chain,
        render: async (ctx) => {
          if (slowRender > 0) {
            begun++;
            await new Promise((resolve) => setTimeout(resolve, slowRender));
          }
          return rendering(shown)(ctx);
        },
      }),
      chain,
    };
    chain.clock = h.clock.now;
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, 1000);
    shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    // The try begins when the interval ends. Its read takes twenty seconds, and then its render twenty more.
    chain.delayNext = 20_000;
    slowRender = 20_000;
    await advance(h, INTERVAL_MS - 1000);
    await advance(h, 20_000);
    await eventually(() => begun === 1);
    await advance(h, 20_000);
    await eventually(() => pushed(h.notified).length === 2);
    expect(h.errors).toEqual([]);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
  });
});

/// Instances of an issuer on one store, as a fleet of processes is. Each
///  has its own clock (`aheadMs`: how far it runs ahead of the others), store
///  calls that can be made to fail (`fails`, by the name of the call and the
///  pass it is for), and switches: `stopped` (every store call and push of
///  it fails from then on, as a process that is gone makes none),
///  `hangRender` (a render that never settles), `renderThrows`.
function fleet() {
  const clock = createClock();
  const chain = new FakeChain();
  chain.clock = clock.now;
  const base = memoryStores({ now: clock.now });
  const shown: Shown = { state: "a", renders: [] };
  const notified: Notified[] = [];
  const instance = (opts: { aheadMs?: number; fails?: (call: string, key?: string) => boolean } = {}) => {
    const self = { stopped: false, hangRender: false, renderThrows: false, calls: {} as Record<string, number>, errors: [] as Array<{ error: unknown; operation: string }> };
    const call = <T,>(name: string, key: string | undefined, run: () => Promise<T>): Promise<T> => {
      self.calls[name] = (self.calls[name] ?? 0) + 1;
      if (self.stopped) return Promise.reject(new Error("the process has stopped"));
      if (opts.fails?.(name, key)) return Promise.reject(new Error("ECONNRESET"));
      return run();
    };
    const passes: PassStore = {
      ...base.passes,
      get: (key) => call("get", key, () => base.passes.get(key)),
      put: (record) => call("put", record.tokenId, () => base.passes.put(record)),
      replace: (record, read) => call("put", record.tokenId, () => base.passes.replace!(record, read)),
      create: (record) => base.passes.create!(record),
      owe: (key, mark) => call("owe", key, () => base.passes.owe!(key, mark)),
      owedMarks: (key) => call("owedMarks", key, () => base.passes.owedMarks!(key)),
      settleOwed: (key, marks) => call("settleOwed", key, () => base.passes.settleOwed!(key, marks)),
      owed: () => call("owed", undefined, () => base.passes.owed!()),
    };
    const render = rendering(shown);
    const h = buildHarness({
      stores: { ...base, passes },
      chain,
      now: () => clock.now() + (opts.aheadMs ?? 0),
      providers: fakeProviders(notified).map((p) => ({
        ...p,
        notifyUpdate: (ctx: PassContext) => (self.stopped ? Promise.reject(new Error("the process has stopped")) : p.notifyUpdate!(ctx)),
      })),
      render: (ctx) => {
        if (self.hangRender) return new Promise<PassContent>(() => {});
        if (self.renderThrows) throw new Error("the render failed");
        return render(ctx);
      },
      onError: (error, context) => void self.errors.push({ error, operation: context.operation }),
    });
    return { ...h, chain, clock, self };
  };
  /// Let `ms` pass on the shared clock and on every timer, `step` at a go.
  const run = async (ms: number, step = 1000) => {
    for (let t = 0; t < ms; t += step) {
      clock.advance(step);
      await vi.advanceTimersByTimeAsync(step);
      await settle(3);
    }
  };
  const shows = (tokenId = TOKEN_ID) =>
    notified.filter((n) => n.format === "google" && n.ctx.token.tokenId === tokenId).map((n) => stateOf(n.ctx.content));
  return { clock, chain, base, shown, notified, instance, run, shows };
}

describe("the rate per pass: a store call that fails, a turn that is held long, a clock that runs ahead", () => {
  for (const failing of ["owedMarks", "owe", "get"] as const) {
    it(`a try at an update that was put off whose ${failing} call fails is tried again by the process an interval later: a long-running process needs no sweep for it`, async () => {
      const f = fleet();
      let fail = false;
      const a = f.instance({
        fails: (call) => {
          if (!fail || call !== failing) return false;
          fail = false;
          return true;
        },
      });
      await issuePassTo(a, newSigner());
      await a.issuer.onPassUpdate(TOKEN_ID);
      await f.run(1000);
      f.shown.state = "b";
      await a.issuer.onPassUpdate(TOKEN_ID);
      // The next such call is the timer's, and it fails once.
      fail = true;
      await f.run(INTERVAL_MS);
      expect(fail).toBe(false);
      expect(f.shows()).toEqual(["a"]);
      expect(a.self.errors.map((e) => e.operation)).toEqual(["update:owed"]);
      await f.run(INTERVAL_MS + 1000);
      expect(f.shows()).toEqual(["a", "b"]);
      expect(await owedMarks(f.base)).toEqual([]);
    });
  }

  it("while the store keeps failing, the process tries again after one interval, then two, then four, an hour at most between tries, and makes the update once the store answers", async () => {
    const f = fleet();
    let down = false;
    const a = f.instance({ fails: (call) => down && call === "owedMarks" });
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    await f.run(1000);
    f.shown.state = "b";
    await a.issuer.onPassUpdate(TOKEN_ID);
    down = true;
    const tries: number[] = [];
    const start = f.clock.now();
    let seen = a.self.calls.owedMarks ?? 0;
    for (let t = 0; t < 3 * 3_600_000; t += 10_000) {
      await f.run(10_000, 10_000);
      const calls = a.self.calls.owedMarks ?? 0;
      if (calls > seen) tries.push(Math.round((f.clock.now() - start) / 1000));
      seen = calls;
    }
    const gaps = tries.slice(1).map((at, i) => at - tries[i]!);
    // 10 s, 20 s, 40 s ... and never more than an hour (and the 10 s step this test takes).
    expect(tries[0]).toBeLessThanOrEqual(20);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]).toBeGreaterThanOrEqual(gaps[i - 1]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(3_610);
    expect(Math.max(...gaps)).toBeGreaterThanOrEqual(3_590);
    expect(tries.length).toBeGreaterThan(8);
    expect(tries.length).toBeLessThan(14);
    expect(f.shows()).toEqual(["a"]);
    down = false;
    await f.run(3_610_000, 10_000);
    expect(f.shows()).toEqual(["a", "b"]);
    expect(await owedMarks(f.base)).toEqual([]);
  }, 120_000);

  it("the sweep goes on past a pass whose store call fails: that pass is reported and counted as left, the others are made, and the process tries it again itself", async () => {
    const f = fleet();
    const OTHER = "413";
    const a = f.instance();
    const [one, two] = [newSigner(), newSigner()];
    await issuePassTo(a, one);
    await issuePassTo(a, two, OTHER);
    await a.issuer.onPassUpdate(TOKEN_ID);
    await a.issuer.onPassUpdate(OTHER);
    await f.run(1000);
    f.shown.state = "b";
    await a.issuer.onPassUpdate(TOKEN_ID);
    await a.issuer.onPassUpdate(OTHER);
    // The process that put both off stops before its timers run.
    a.self.stopped = true;
    await f.run(INTERVAL_MS);
    let failing = true;
    const b = f.instance({ fails: (call, key) => failing && call === "get" && key === TOKEN_ID });
    expect(await b.issuer.sendOwed()).toEqual({ made: 1, left: 1 });
    expect(b.self.errors.map((e) => e.operation)).toEqual(["update:owed"]);
    expect(f.shows(OTHER)).toEqual(["a", "b"]);
    expect(f.shows()).toEqual(["a"]);
    failing = false;
    await f.run(2 * INTERVAL_MS);
    expect(f.shows()).toEqual(["a", "b"]);
    expect(await f.base.passes.owed!()).toEqual([]);
  });

  for (const { after, settles } of [
    { after: 12_000, settles: 20_000 },
    { after: 40_000, settles: 1_000 },
  ]) {
    it(`an instance that stops while it has a pass's turn costs the others a few looks at the ledger and not one every half second, and their updatesSettled does not wait the turn out (a signal ${after / 1000} s into the turn)`, async () => {
      const f = fleet();
      const x = f.instance();
      const y = f.instance();
      await issuePassTo(x, newSigner());
      await x.issuer.onPassUpdate(TOKEN_ID);
      await f.run(INTERVAL_MS + 1000);
      f.shown.state = "b";
      x.self.hangRender = true;
      void x.issuer.onPassUpdate(TOKEN_ID).catch(() => undefined);
      await eventually(async () => (await owedMarks(f.base)).some((mark) => kindOf(mark) === "r"));
      x.self.stopped = true;
      // Later, a signal on another instance.
      await f.run(after);
      f.shown.state = "c";
      const looks = y.self.calls.owedMarks ?? 0;
      const start = f.clock.now();
      await y.issuer.onPassUpdate(TOKEN_ID);
      let settledAfter: number | null = null;
      void y.issuer.updatesSettled().then(() => (settledAfter = f.clock.now() - start));
      let landedAfter: number | null = null;
      for (let t = 0; t < 200_000 && landedAfter === null; t += 500) {
        await f.run(500, 500);
        if (f.shows().at(-1) === "c") landedAfter = f.clock.now() - start;
      }
      // The turn is held for 95 s at most from when it was taken.
      expect(landedAfter).not.toBeNull();
      expect(landedAfter!).toBeGreaterThanOrEqual(95_000 - after - 1_500);
      expect(landedAfter!).toBeLessThanOrEqual(95_000 - after + 3_000);
      // A stand back longer than an interval is not waited for.
      expect(settledAfter).not.toBeNull();
      expect(settledAfter!).toBeLessThanOrEqual(settles);
      expect((y.self.calls.owedMarks ?? 0) - looks).toBeLessThanOrEqual(10);
      expect(await owedMarks(f.base)).toEqual([]);
    });
  }

  it("an update whose last call on the ledger fails was made all the same: the signal's caller is answered, and onError hears it", async () => {
    const f = fleet();
    let fail = false;
    const a = f.instance({
      fails: (call) => {
        if (!fail || call !== "settleOwed") return false;
        fail = false;
        return true;
      },
    });
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    await f.run(INTERVAL_MS + 1000);
    f.shown.state = "b";
    fail = true;
    await expect(a.issuer.onPassUpdate(TOKEN_ID)).resolves.toMatchObject({ updated: 1 });
    expect(fail).toBe(false);
    expect(f.shows()).toEqual(["a", "b"]);
    expect(a.self.errors.map((e) => e.operation)).toEqual(["update:owed"]);
    // The process takes what the ledger still holds off by itself, once that turn's time is up, and pushes nothing for it.
    await f.run(100_000);
    expect(await owedMarks(f.base)).toEqual([]);
    expect(f.shows()).toEqual(["a", "b"]);
    f.shown.state = "c";
    await a.issuer.onPassUpdate(TOKEN_ID);
    await f.run(INTERVAL_MS + 1000);
    expect(f.shows()).toEqual(["a", "b", "c"]);
    expect(await owedMarks(f.base)).toEqual([]);
  });

  it("a turn taken on a clock an hour ahead of this one holds the pass for a turn's time on this clock, not for that hour", async () => {
    const f = fleet();
    const fast = f.instance({ aheadMs: 3_600_000 });
    const y = f.instance();
    await issuePassTo(y, newSigner());
    await y.issuer.onPassUpdate(TOKEN_ID);
    await f.run(INTERVAL_MS + 1000);
    f.shown.state = "b";
    fast.self.hangRender = true;
    void fast.issuer.onPassUpdate(TOKEN_ID).catch(() => undefined);
    await eventually(async () => (await owedMarks(f.base)).some((mark) => kindOf(mark) === "r"));
    fast.self.stopped = true;
    f.shown.state = "c";
    const start = f.clock.now();
    await y.issuer.onPassUpdate(TOKEN_ID);
    let landedAfter: number | null = null;
    for (let t = 0; t < 600_000 && landedAfter === null; t += 1000) {
      await f.run(1000);
      if (f.shows().at(-1) === "c") landedAfter = f.clock.now() - start;
    }
    expect(landedAfter).not.toBeNull();
    expect(landedAfter!).toBeLessThanOrEqual(100_000);
    expect(await owedMarks(f.base)).toEqual([]);
  }, 60_000);

  it("the back off of a try that failed on a clock an hour ahead of this one ends after its own length on this clock", async () => {
    const f = fleet();
    const fast = f.instance({ aheadMs: 3_600_000 });
    const y = f.instance();
    await issuePassTo(y, newSigner());
    await y.issuer.onPassUpdate(TOKEN_ID);
    await f.run(INTERVAL_MS + 1000);
    f.shown.state = "b";
    // The fast instance takes the signal, its render fails, and it marks the update as owed after its back off, on its clock.
    fast.self.renderThrows = true;
    await fast.issuer.onPassUpdate(TOKEN_ID);
    fast.self.stopped = true;
    expect((await owedMarks(f.base)).map((mark) => [kindOf(mark), triesOf(mark)])).toEqual([["s", 1]]);
    const start = f.clock.now();
    await f.run(2 * INTERVAL_MS);
    await y.issuer.sendOwed();
    let landedAfter: number | null = null;
    for (let t = 0; t < 600_000 && landedAfter === null; t += 1000) {
      await f.run(1000);
      if (f.shows().at(-1) === "b") landedAfter = f.clock.now() - start;
    }
    expect(landedAfter).not.toBeNull();
    expect(landedAfter!).toBeLessThanOrEqual(60_000);
    expect(await owedMarks(f.base)).toEqual([]);
  }, 60_000);

  it("kvStores removes the marks an update answers a few at a time: a thousand signals inside an interval do not end in two thousand calls at once", async () => {
    const clock = createClock();
    const kv = memoryKv({ now: clock.now });
    let inFlightCalls = 0;
    let peak = 0;
    let removes = 0;
    const counted = Object.fromEntries(
      Object.entries(kv).map(([name, fn]) => [
        name,
        async (...args: unknown[]) => {
          if (name === "setRemove") removes++;
          inFlightCalls++;
          peak = Math.max(peak, inFlightCalls);
          try {
            return await (fn as (...a: unknown[]) => Promise<unknown>).apply(kv, args);
          } finally {
            inFlightCalls--;
          }
        },
      ]),
    ) as unknown as KeyValueStore;
    const stores = kvStores(counted, { chainId: 1, contract: CONTRACT });
    const h = harness({ stores, now: clock.now });
    h.chain.clock = clock.now;
    const timed = { clock, issuer: h.issuer };
    await issuePassTo(h, newSigner());
    h.shown.renders.length = 0;
    await h.issuer.onPassUpdate(TOKEN_ID);
    clock.advance(1000);
    for (let i = 0; i < 1000; i++) await h.issuer.onPassUpdate(TOKEN_ID);
    expect(await owedMarks(stores)).toHaveLength(1000);
    peak = 0;
    removes = 0;
    await pass(timed, INTERVAL_MS);
    await settle();
    expect(removes).toBeGreaterThanOrEqual(2000);
    expect(peak).toBeLessThanOrEqual(40);
    expect(await owedMarks(stores)).toEqual([]);
    expect(h.shown.renders).toHaveLength(2);
  });
});

describe("the rate per pass: a rotation on another instance is never undone by an update", () => {
  /// Two instances on one store. A's first write of a record that `holds`
  ///  names after `arm` is held in flight, while B sees a sale and rotates.
  ///  Every push is noted with the instance, the serial, whether it was
  ///  voided and what the card shows (live, dark or superseded).
  function twoOnOneStore(holds: (record: PassRecord) => boolean, more: Partial<CreateIssuerOptions> & { chain?: FakeChain } = {}) {
    const clock = createClock();
    const chain = more.chain ?? new FakeChain();
    chain.clock = clock.now;
    const base = memoryStores({ now: clock.now });
    const gate = { hold: null as Promise<void> | null, held: 0, release: () => {} };
    const slow: IssuerStores = {
      ...base,
      passes: onWrite(base.passes, async (record) => {
        if (!gate.hold || !holds(record)) return;
        gate.held++;
        const hold = gate.hold;
        gate.hold = null;
        await hold;
      }),
    };
    const pushes: Array<{ by: string; serial: string; voided: boolean; shows: string | undefined }> = [];
    const providers = (by: string): IssuerProvider[] => [
      {
        format: "google",
        confirmsPush: true,
        acquisitionUrl: async () => "https://pay.google.com/gp/v/save/x",
        async notifyUpdate(ctx: PassContext) {
          pushes.push({ by, serial: ctx.content.serial, voided: ctx.content.voided === true, shows: ctx.content.description });
        },
      },
    ];
    const shown: Shown = { state: "a", renders: [] };
    const a = { ...buildHarness({ ...more, chain, now: clock.now, stores: slow, providers: providers("A"), render: rendering(shown) }), chain, clock };
    const b = { ...buildHarness({ ...more, chain, now: clock.now, stores: base, providers: providers("B"), render: rendering(shown) }), chain, clock };
    const arm = () => (gate.hold = new Promise((resolve) => (gate.release = resolve)));
    return { clock, chain, base, gate, pushes, shown, a, b, arm };
  }

  both("a sale that another instance rotates for while a signal's update writes its stamp: the old card is pushed nothing live after its voided push, and the record ends on a card issued to nobody", async () => {
    const t = twoOnOneStore((record) => record.renderedAt !== undefined && record.pushedDigest === undefined);
    const [seller, buyer] = [newSigner(), newSigner()];
    await issuePassTo(t.a, seller);
    const s1 = (await t.base.passes.get(TOKEN_ID))!.serial;
    t.clock.advance(20_000);
    t.arm();
    const signal = t.a.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => t.gate.held === 1);
    // The sale lands now, and B (a watcher, a webhook) rotates.
    t.chain.setOwner(TOKEN_ID, buyer.address);
    expect(await t.b.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address)).toBe(true);
    expect((await t.base.passes.get(TOKEN_ID))!.serial).not.toBe(s1);
    t.gate.release();
    await signal;
    await settle();
    const toS1 = t.pushes.filter((p) => p.serial === s1);
    expect(toS1.map((p) => p.voided)).not.toContain(false);
    expect(toS1.at(-1)).toMatchObject({ voided: true });
    const after = (await t.base.passes.get(TOKEN_ID))!;
    expect(after.serial).not.toBe(s1);
    expect(after.lastIssuedTo).toBeNull();
    // Nothing is owed to a card that is gone.
    t.clock.advance(120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(t.pushes.filter((p) => p.serial === s1 && !p.voided)).toEqual([]);
    expect(await t.base.passes.owed!()).toEqual([]);
  });

  both("ERC-1155: a lost holding that another instance retires while a signal's update writes its stamp: the old card is pushed nothing live after its voided push, and the record ends on a card issued to nobody", async () => {
    const chain = new FakeChain1155();
    const t = twoOnOneStore((record) => record.renderedAt !== undefined && record.pushedDigest === undefined, { standard: "erc1155", chain });
    const [alice, bob] = [newSigner(), newSigner()];
    chain.setBalance(ID, alice.address, 1n);
    expect((await claim(t.a, alice, ID)).res.status).toBe(200);
    const key = `${ID}:${alice.address.toLowerCase()}`;
    const s1 = (await t.base.passes.get(key))!.serial;
    t.clock.advance(20_000);
    t.arm();
    const signal = t.a.issuer.onPassUpdate(ID);
    await eventually(() => t.gate.held === 1);
    // Alice's unit goes to Bob now, and B (a watcher, a webhook) retires her pass.
    chain.setBalance(ID, alice.address, 0n);
    chain.setBalance(ID, bob.address, 1n);
    expect(await t.b.issuer.onTransfer(ID, alice.address, bob.address)).toBe(true);
    expect((await t.base.passes.get(key))!.serial).not.toBe(s1);
    t.gate.release();
    await signal;
    await settle();
    const toS1 = t.pushes.filter((p) => p.serial === s1);
    expect(toS1.length).toBeGreaterThan(0);
    expect(toS1.map((p) => p.voided)).not.toContain(false);
    const after = (await t.base.passes.get(key))!;
    expect(after.serial).not.toBe(s1);
    expect(after.lastIssuedTo).toBeNull();
  });

  both("ERC-1155: a pass that another instance takes dark while a transfer's update writes its stamp: the update reads the balance again in its turn, nothing live follows the dark push, and the record stays dark", async () => {
    const chain = new FakeChain1155();
    const t = twoOnOneStore((record) => record.renderedAt !== undefined && record.pushedDigest === undefined, { standard: "erc1155", ...signedOnly, chain });
    const [alice, bob] = [newSigner(), newSigner()];
    chain.setBalance(ID, alice.address, 1n);
    expect((await claim(t.a, alice, ID)).res.status).toBe(200);
    const key = `${ID}:${alice.address.toLowerCase()}`;
    const s1 = (await t.base.passes.get(key))!.serial;
    t.clock.advance(20_000);
    t.arm();
    // Bob sends Alice a unit: A's holdings check reads that she holds, and
    // the update it brings about takes the pass's turn.
    chain.setBalance(ID, alice.address, 2n);
    const transfer = t.a.issuer.onTransfer(ID, bob.address, alice.address);
    await eventually(() => t.gate.held === 1);
    // Alice sells both now, and B's holdings check takes her pass dark.
    chain.setBalance(ID, alice.address, 0n);
    const checked = await t.b.issuer.checkHoldings(ID, { accounts: [alice.address] });
    expect(checked.dark).toHaveLength(1);
    t.gate.release();
    await transfer;
    await settle();
    const toS1 = t.pushes.filter((p) => p.serial === s1);
    const dark = toS1.findIndex((p) => p.by === "B" && p.shows === "dark");
    expect(dark).toBeGreaterThanOrEqual(0);
    expect(toS1.slice(dark).map((p) => p.shows)).not.toContain("live");
    expect((await t.base.passes.get(key))!.dark).toBe(true);
  });

  both("a sale that another instance rotates for while an update writes its digest, after its push: nothing live follows the voided push, and the token's next signal leaves the record on a card issued to nobody", async () => {
    const t = twoOnOneStore((record) => record.pushedDigest !== undefined);
    const [seller, buyer] = [newSigner(), newSigner()];
    await issuePassTo(t.a, seller);
    const s1 = (await t.base.passes.get(TOKEN_ID))!.serial;
    t.clock.advance(20_000);
    t.arm();
    const signal = t.a.issuer.onPassUpdate(TOKEN_ID);
    await eventually(() => t.gate.held === 1);
    t.chain.setOwner(TOKEN_ID, buyer.address);
    expect(await t.b.issuer.onTransfer(TOKEN_ID, seller.address, buyer.address)).toBe(true);
    t.gate.release();
    await signal;
    await settle();
    const toS1 = () => t.pushes.filter((p) => p.serial === s1);
    expect(toS1().at(-1)).toMatchObject({ voided: true });
    t.clock.advance(INTERVAL_MS + 1000);
    await t.a.issuer.onPassUpdate(TOKEN_ID);
    await settle();
    expect(toS1().at(-1)).toMatchObject({ voided: true });
    const after = (await t.base.passes.get(TOKEN_ID))!;
    expect(after.serial).not.toBe(s1);
    expect(after.lastIssuedTo).toBeNull();
  });
});
