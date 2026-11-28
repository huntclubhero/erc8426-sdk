import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import type { PassContent, PassContext, TokenRef } from "@erc8426/core";
import {
  DEFAULT_UPDATE_INTERVAL_SECONDS,
  IssuerConfigError,
  kvStores,
  memoryKv,
  memoryStores,
  type ActionContext,
  type CreateIssuerOptions,
  type IssuerProvider,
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

type Timed = { clock: { advance(ms: number): void }; issuer: { updatesSent(): Promise<void> } };

/// Let `ms` pass on the issuer's clock and on its timers, and wait for
///  every update the issuer owes. For a moment at which all of them are due:
///  `updatesSent` waits for the ones that are not.
async function pass(h: Timed, ms: number): Promise<void> {
  h.clock.advance(ms);
  await vi.advanceTimersByTimeAsync(ms);
  await h.issuer.updatesSent();
}

/// The same, for a moment at which an owed update is not due yet: instead
///  of waiting for it, give anything that did start a moment of real time.
const realSetTimeout = setTimeout;
async function advance(h: Timed, ms: number): Promise<void> {
  h.clock.advance(ms);
  await vi.advanceTimersByTimeAsync(ms);
  await new Promise((resolve) => realSetTimeout(resolve, 25));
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
    expect(shown.renders).toHaveLength(2);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    shown.state = "c";
    await h.issuer.onPassUpdate(TOKEN_ID);
    slow = undefined;
    finish();
    await pass(h, INTERVAL_MS);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b", "c"]);
    expect(shown.renders).toHaveLength(3);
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
    await advance(h, 0);
    expect(shown.renders).toHaveLength(2);
    await advance(h, 1000);
    slow = undefined;
    shown.state = "2";
    await h.issuer.onPassUpdate(TOKEN_ID);
    // The interval ends while the first render is still on its way.
    await advance(h, INTERVAL_MS - 1000);
    expect(pushed(h.notified)).toHaveLength(0);
    finish();
    await first;
    await h.issuer.updatesSent();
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
    await advance(h, 100);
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
    expect(pushed(h.notified).map(stateOf)).toEqual(["a"]);
    expect(h.errors).toHaveLength(1);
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
    for (let i = 0; i < 5; i++) await advance(h, INTERVAL_MS);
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
    expect(record.renderedAt).toBe(h.clock.now());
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
        await slow;
        await google.notifyUpdate!(ctx);
      },
    };
    const h = harness({ stores: { ...inner, passes }, providers: [provider] });
    await issuePassTo(h, newSigner());
    let land = () => {};
    slow = new Promise((resolve) => (land = resolve));
    const first = h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, 0);
    // A second signal reads the record while the push is still on its way...
    let arrive = () => {};
    late = new Promise((resolve) => (arrive = resolve));
    const second = h.issuer.onPassUpdate(TOKEN_ID);
    await advance(h, 0);
    // ...the push lands, and only then does that read come back.
    land();
    await advance(h, 0);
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
    await Promise.all([t.a.issuer.updatesSent(), t.b.issuer.updatesSent()]);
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
    expect(harness().issuer.config.updateRate).toEqual({ intervalSeconds: 10 });
    expect(harness({ updateRate: {} }).issuer.config.updateRate).toEqual({ intervalSeconds: 10 });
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
    await h.issuer.updatesSent();
    expect(h.shown.renders).toHaveLength(10);
  });
});

describe("the rate per pass: updatesSent", () => {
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
    await h.issuer.updatesSent();
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(pushed(h.notified).map(stateOf)).toEqual(["a", "b"]);
    expect(h.shown.renders).toHaveLength(2);
  });

  it("does not keep a process alive for an owed update, until updatesSent is awaited", async () => {
    vi.useRealTimers();
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    try {
      const h = harness({ updateRate: { intervalSeconds: 1 }, now: () => Date.now() });
      h.chain.clock = () => Date.now();
      await issuePassTo(h, newSigner());
      timeouts.mockClear();
      await h.issuer.onPassUpdate(TOKEN_ID);
      await h.issuer.onPassUpdate(TOKEN_ID);
      // The one timer set while the two signals were handled: the owed update's.
      expect(timeouts.mock.calls.map(([, delay]) => delay! > 0 && delay! <= 1000)).toEqual([true]);
      const timer = timeouts.mock.results[0]!.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      const sent = h.issuer.updatesSent();
      expect(timer.hasRef()).toBe(true);
      await sent;
      expect(h.shown.renders.at(-1)!.superseded).toBe(false);
    } finally {
      timeouts.mockRestore();
    }
  });
});
