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
  type KeyValueStore,
  type PassRecord,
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
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.owedSince).toBeDefined();
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b", "c"]);
    expect(shown.renders).toHaveLength(3);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.owedSince).toBeUndefined();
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
    // The interval ends while the first render is still on its way.
    await advance(h, INTERVAL_MS - 1000);
    expect(pushed(h.notified)).toHaveLength(0);
    finish();
    await first;
    await h.issuer.updatesSettled();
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
    h.chain.failing = false;
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
  });

  it("tries an owed update three times, then leaves it to the pass's next signal", async () => {
    const h = harness();
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.chain.failing = true;
    for (let i = 0; i < 5; i++) {
      await advance(h, INTERVAL_MS);
      // Each try has failed, and set the next where there is one, before the next interval.
      if (i < 3) await eventually(() => h.errors.length === i + 1 && vi.getTimerCount() === (i < 2 ? 1 : 0));
    }
    expect(h.errors).toHaveLength(3);
    h.chain.failing = false;
    await pass(h, INTERVAL_MS * 3);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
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

  it("sends the content again when a provider did not take the push", async () => {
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
    refuse = false;
    await pass(h, INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(notified, "google")).toHaveLength(1);
    // Taken by every provider now, so the same content is not sent a third time.
    await pass(h, INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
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
    await Promise.all([t.a.issuer.updatesSettled(), t.b.issuer.updatesSettled()]);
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
    expect(harness().issuer.config.updateRate).toEqual({ intervalSeconds: 10, pushUnchanged: false });
    expect(harness({ updateRate: {} }).issuer.config.updateRate).toEqual({ intervalSeconds: 10, pushUnchanged: false });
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
  const stores = kvStores(memoryKv({ now: clock.now }), { chainId: 1, contract: CONTRACT });
  const shown: Shown = { state: "a", renders: [] };
  const notified: Notified[] = [];
  const instance = (more: Partial<CreateIssuerOptions> = {}) => ({
    ...buildHarness({ stores, chain, now: clock.now, render: rendering(shown), providers: fakeProviders(notified), ...overrides, ...more }),
    chain,
    clock,
  });
  return { clock, chain, stores, shown, notified, instance };
}

/// A pass store that counts what it is asked.
function countingStores() {
  const inner = memoryStores();
  const counts = { gets: 0, puts: 0 };
  const passes = {
    ...inner.passes,
    async get(key: string) {
      counts.gets++;
      return inner.passes.get(key);
    },
    async put(record: PassRecord) {
      counts.puts++;
      return inner.passes.put(record);
    },
  };
  return { stores: { ...inner, passes }, counts };
}

describe("the rate per pass: an update that was put off does not depend on the process that put it off", () => {
  it("marks the record as owed an update before the signal's caller is answered", async () => {
    const s = onOneStore();
    const a = s.instance();
    await issuePassTo(a, newSigner());
    await a.issuer.onPassUpdate(TOKEN_ID);
    expect((await s.stores.passes.get(TOKEN_ID))!.owedSince).toBeUndefined();
    expect(await s.stores.passes.owed!()).toEqual([]);
    s.clock.advance(2000);
    s.shown.state = "b";
    expect((await a.issuer.onPassUpdate(TOKEN_ID)).updated).toBe(1);
    const record = (await s.stores.passes.get(TOKEN_ID))!;
    expect(record.owedSince).toBe(record.renderedAt);
    expect(await s.stores.passes.owed!()).toEqual([TOKEN_ID]);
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
    expect((await s.stores.passes.get(TOKEN_ID))!.owedSince).toBeUndefined();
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
    expect((await s.stores.passes.get(TOKEN_ID))!.owedSince).toBeUndefined();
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

  it("a process that ends while it is making an owed update leaves it owed", async () => {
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
    const begun = (await s.stores.passes.get(TOKEN_ID))!;
    expect(begun.renderedAt).toBe(Math.ceil(s.clock.now() / 1000));
    expect(begun.owedSince).toBeDefined();
    s.clock.advance(INTERVAL_MS);
    expect(await s.instance().issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(pushed(s.notified).map(stateOf)).toEqual(["a", "b"]);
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
    expect((await s.stores.passes.get(TOKEN_ID))!.owedSince).toBeUndefined();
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
    expect(await h.issuer.stores.passes.owed!()).toEqual([`${ID}:${alice.address.toLowerCase()}`]);
    h.shown.renders.length = 0;
    h.clock.advance(INTERVAL_MS);
    expect(await h.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(h.shown.renders.map((r) => r.owner)).toEqual([alice.address]);
  });

  it("refuses to sweep a store that cannot list what is owed, and has nothing to sweep with the rate off", async () => {
    const inner = memoryStores();
    const { owed: _owed, ...passes } = inner.passes;
    await expect(harness({ stores: { ...inner, passes } }).issuer.sendOwed()).rejects.toThrow(IssuerConfigError);
    expect(await harness({ updateRate: false }).issuer.sendOwed()).toEqual({ made: 0, left: 0 });
  });

  it("kvStores lists what is owed, with the store's set operations and without, and drops a pass that is owed no more", async () => {
    const record = (owedSince?: number): PassRecord => ({
      tokenId: "7",
      serial: "s",
      generation: 0,
      lastIssuedTo: null,
      links: {},
      downloads: {},
      updatedAt: 1,
      rotatedAt: 1,
      ...(owedSince === undefined ? {} : { renderedAt: owedSince, owedSince }),
    });
    const withSets = memoryKv();
    const { setAdd: _a, setRemove: _r, setMembers: _m, ...withoutSets } = memoryKv();
    for (const kv of [withSets, withoutSets as KeyValueStore]) {
      const { passes } = kvStores(kv, { chainId: 1, contract: CONTRACT });
      expect(await passes.owed!()).toEqual([]);
      await passes.put(record(100));
      await passes.put({ ...record(100), tokenId: "8" });
      expect((await passes.owed!()).sort()).toEqual(["7", "8"]);
      await passes.put(record());
      expect(await passes.owed!()).toEqual(["8"]);
      // And the list the store keeps no longer names it.
      const ns = kvKeyNamespace({ chainId: 1, contract: CONTRACT });
      const kept = kv.setMembers ? await kv.setMembers(`${ns}owed`) : (JSON.parse((await kv.get(`${ns}owed-list`))!) as string[]);
      expect(kept).toEqual(["8"]);
      await passes.put(record(200));
      expect((await passes.owed!()).sort()).toEqual(["7", "8"]);
    }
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
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.owedSince).toBeDefined();
    renderFails = false;
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.owedSince).toBeUndefined();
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
      const record = (await h.issuer.stores.passes.get(TOKEN_ID))!;
      expect(record.owedSince).toBe(record.renderedAt);
      renderFails = false;
      if (by === "timer") await pass(h, INTERVAL_MS);
      else {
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
    await h.issuer.stores.passes.put({ ...record, renderedAt: record.renderedAt! + 1, owedSince: record.renderedAt! + 1 });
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
  it("writes the record once for all the signals of one second, and once more to put the first of them off", async () => {
    const { stores, counts } = countingStores();
    const h = harness({ stores });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.clock.advance(1000);
    counts.puts = 0;
    h.shown.renders.length = 0;
    for (let i = 0; i < 100; i++) await h.issuer.onPassUpdate(TOKEN_ID);
    expect(h.shown.renders).toHaveLength(0);
    // `updatedAt` moved once, and the owed mark was written once.
    expect(counts.puts).toBe(2);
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
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    await pass(h, INTERVAL_MS);
    appleDown = false;
    h.shown.state = "a";
    await h.issuer.onPassUpdate(TOKEN_ID);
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
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.owedSince).toBeDefined();
    hangs = false;
    shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["b"]);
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
    expect(h.issuer.config.updateRate).toEqual({ intervalSeconds: 10, pushUnchanged: true });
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
    expect([kept.renderedAt, kept.owedSince, kept.pushedDigest].every((v) => v !== undefined)).toBe(true);
    // A deploy with the rate off, then one with it on again.
    await s.instance({ updateRate: false }).issuer.onPassUpdate(TOKEN_ID);
    const after = (await s.stores.passes.get(TOKEN_ID))!;
    expect([after.renderedAt, after.owedSince, after.pushedDigest]).toEqual([undefined, undefined, undefined]);
    expect(await s.instance().issuer.sendOwed()).toEqual({ made: 0, left: 0 });
  });

  it("a store that keeps only the members it knows: every signal is rendered and pushed, and the operator is told once", async () => {
    const inner = memoryStores();
    const warnings: string[] = [];
    const passes = {
      ...inner.passes,
      async put(record: PassRecord) {
        // What a table with the columns of 0.5.3 would write.
        const { renderedAt: _r, owedSince: _o, pushedDigest: _d, ...known } = record;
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

  it("a store that does not keep the owed mark is given no update to keep: the signal is rendered at once", async () => {
    const inner = memoryStores();
    const warnings: string[] = [];
    const passes = {
      ...inner.passes,
      async put(record: PassRecord) {
        const { owedSince: _o, ...known } = record;
        return inner.passes.put(known as PassRecord);
      },
    };
    const h = harness({ stores: { ...inner, passes }, onWarning: (w) => warnings.push(w) });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "b";
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.shown.state = "c";
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b", "c"]);
    expect(warnings.filter((w) => /did not hand back PassRecord\.owedSince/.test(w))).toHaveLength(1);
    // Nothing waits on a timer.
    await h.issuer.updatesSettled();
  });
});
