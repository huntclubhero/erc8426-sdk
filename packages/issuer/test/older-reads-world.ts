import { expect } from "vitest";
import type { Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { TokenRef } from "@erc8426/core";
import type { CreateIssuerOptions, IssuerStores, PassRecord } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, proof, signChallenge, type Harness } from "./helpers.js";

/// Shared by the older-reads tests: a chain with a history, read through
///  nodes that can be behind it.
///
///  Every change is recorded with the block it happened in, so every node
///  tells the truth about the blocks it has. A read at the tag is answered
///  by a node `behind.tag` blocks behind the newest block, and the head is
///  named by a node `behind.head` blocks behind it (one provider whose calls
///  are spread over several backends). A read at a named block is answered
///  by the node that names the head, and a node cannot answer for a block it
///  has not reached.
export class History extends FakeChain {
  /// The newest block of the chain.
  top = 100n;
  behind = { tag: 0n, head: 0n };
  /// Calls by kind, so that a test can say what a request costs.
  calls = { blockNumber: 0, ownerOf: 0, userOf: 0, balanceOf: 0 };
  /// Called with every answer before it is handed back, so that a test can
  ///  hold one read in flight. The answer is the chain's as it was when the
  ///  read was taken, whatever happens while it is held.
  deliver: (kind: ReadKind, named: bigint | undefined) => Promise<void> | void = () => undefined;
  private owned: { from: bigint; owner: Address | null }[] = [];
  private rented: { from: bigint; user: Address | null }[] = [];
  private balances = new Map<string, { from: bigint; balance: bigint }[]>();

  /// Both nodes `blocks` behind the newest block.
  nodeBehind(blocks: bigint): void {
    this.behind = { tag: blocks, head: blocks };
  }
  /// Both nodes at `block`, wherever the chain is.
  nodeAt(block: bigint): void {
    this.nodeBehind(this.top - block);
  }
  /// The chain reaches `block`, and nothing else changes.
  mineTo(block: bigint): void {
    if (block > this.top) this.top = block;
  }
  /// From `block` on the token is owned by `owner` (null: it does not exist).
  own(block: bigint, owner: Address | null): void {
    this.owned.push({ from: block, owner });
    this.mineTo(block);
  }
  /// From `block` on the token's ERC-4907 user is `user` (null: none).
  rent(block: bigint, user: Address | null): void {
    this.rented.push({ from: block, user });
    this.mineTo(block);
  }
  /// From `block` on `account` holds `balance` units of the id (ERC-1155).
  hold(block: bigint, account: Address, balance: bigint): void {
    const key = account.toLowerCase();
    this.balances.set(key, [...(this.balances.get(key) ?? []), { from: block, balance }]);
    this.mineTo(block);
  }
  /// A reorganization: every block above `block` is dropped, with what
  ///  happened in it.
  cutBackTo(block: bigint): void {
    this.owned = this.owned.filter((step) => step.from <= block);
    this.rented = this.rented.filter((step) => step.from <= block);
    for (const [key, steps] of this.balances) this.balances.set(key, steps.filter((step) => step.from <= block));
    this.top = block;
  }

  private headNow(): bigint {
    return this.top - this.behind.head;
  }
  /// The block a read is answered for.
  private blockOf(named: bigint | undefined): bigint {
    if (this.failing) throw new Error("rpc unavailable");
    if (named === undefined) return this.top - this.behind.tag;
    if (named > this.headNow()) throw new Error("header not found");
    return named;
  }
  private static at<T>(steps: { from: bigint }[], block: bigint, pick: (step: any) => T, none: T): T {
    let value = none;
    for (const step of steps) if (step.from <= block) value = pick(step);
    return value;
  }

  async blockNumber(): Promise<bigint> {
    this.calls.blockNumber++;
    if (this.failing) throw new Error("rpc unavailable");
    const head = this.headNow();
    await this.deliver("blockNumber", undefined);
    return head;
  }
  /// The same chain through another provider, whose nodes are `blocks`
  ///  behind: for a second issuer instance over the same store.
  through(blocks: bigint): History {
    const view = Object.create(this) as History;
    view.behind = { tag: blocks, head: blocks };
    view.calls = { blockNumber: 0, ownerOf: 0, userOf: 0, balanceOf: 0 };
    view.deliver = () => undefined;
    view.reads = 0;
    return view;
  }
  override async ownerOf(_token: TokenRef, blockNumber?: bigint): Promise<Address | null> {
    this.reads++;
    this.calls.ownerOf++;
    const owner = History.at(this.owned, this.blockOf(blockNumber), (step) => step.owner as Address | null, null);
    await this.deliver("ownerOf", blockNumber);
    return owner;
  }
  override async userOf(_token: TokenRef, blockNumber?: bigint): Promise<{ user: Address | null; expires: bigint }> {
    this.reads++;
    this.calls.userOf++;
    const user = History.at(this.rented, this.blockOf(blockNumber), (step) => step.user as Address | null, null);
    await this.deliver("userOf", blockNumber);
    return { user, expires: 0n };
  }
  async balanceOf(_token: TokenRef, account: Address, blockNumber?: bigint): Promise<bigint> {
    this.reads++;
    this.calls.balanceOf++;
    const balance = History.at(this.balances.get(account.toLowerCase()) ?? [], this.blockOf(blockNumber), (step) => step.balance as bigint, 0n);
    await this.deliver("balanceOf", blockNumber);
    return balance;
  }
}

export type ReadKind = "blockNumber" | "ownerOf" | "userOf" | "balanceOf";

/// Hold the next read of `kind` taken at the tag (or at a named block) in
///  flight: `reached` resolves when it has been taken, and it is handed back
///  once `release` is called. Every other read is answered at once.
export function holdNextRead(chain: History, kind: ReadKind, at: "tag" | "named" = "tag", skip = 0) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  let left = skip;
  let armed = true;
  chain.deliver = async (k, named) => {
    if (!armed || k !== kind || (at === "tag") !== (named === undefined)) return;
    if (left > 0) {
      left -= 1;
      return;
    }
    armed = false;
    reach();
    await released;
  };
  return { reached, release };
}

/// One issuer instance's view of a shared store and of the chain, counting
///  what the instance awaits: every call on a store and every chain read is
///  one step, counted as it starts. `reached(n)` resolves when the instance
///  starts its nth step, so that a test can let one request run exactly as
///  far as a point in another's life, and sweep that point.
export function stepped(base: IssuerStores, chain: History) {
  let steps = 0;
  const waiting: { at: number; go: () => void }[] = [];
  const step = () => {
    steps++;
    for (const w of [...waiting]) {
      if (steps < w.at) continue;
      waiting.splice(waiting.indexOf(w), 1);
      w.go();
    }
  };
  const counted = <T extends object>(inner: T): T =>
    new Proxy(inner, {
      get(target, property) {
        const value = (target as Record<PropertyKey, unknown>)[property];
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          step();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const view = chain.through(0n);
  /// Set by a test to hold one read (see `History.deliver`); every read is
  ///  a step first.
  const hold: { read: History["deliver"] } = { read: () => undefined };
  view.deliver = (kind, named) => {
    step();
    return hold.read(kind, named);
  };
  return {
    stores: { nonces: counted(base.nonces), links: counted(base.links), passes: counted(base.passes) } as IssuerStores,
    chain: view,
    hold,
    made: () => steps,
    reached: (at: number) => new Promise<void>((go) => (steps >= at ? go() : waiting.push({ at, go }))),
  };
}

/// `n` turns of the microtask queue.
export async function ticks(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}
/// `turns` turns of the event loop (a request also waits on work that is
///  not a microtask: a digest, a signature), then `n` of the microtask queue.
export async function pause(turns: number, n = 0): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  await ticks(n);
}

/// The same chain for the ERC-1155 binding: an owner is never read.
export class History1155 extends History {
  override async ownerOf(): Promise<never> {
    throw new Error("ownerOf must never be read under the ERC-1155 binding");
  }
}

export type World = Harness & { chain: History };

export function world(overrides: Partial<CreateIssuerOptions> = {}): World {
  const chain = overrides.standard === "erc1155" ? new History1155() : new History();
  const h = buildHarness({ chain, ...overrides });
  return { ...h, chain };
}

export const ID = "77";

/// The stored record: the token's under ERC-721, the account's under ERC-1155.
export async function recordOf(h: World, account?: Address): Promise<PassRecord> {
  const record = await h.issuer.stores.passes.get(account ? `${ID}:${account.toLowerCase()}` : TOKEN_ID);
  expect(record).not.toBeNull();
  return record!;
}

/// The capability links of the pass, as paths.
export async function linksOf(h: World, account?: Address): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const links = account ? await h.issuer.capabilityLinksFor(ID, account) : await h.issuer.capabilityLinksFor(TOKEN_ID);
  for (const [action, url] of Object.entries(links)) out[action] = new URL(url).pathname;
  return out;
}

/// A signed action, a rotation request and a claim, each with a fresh
///  challenge. `id`: the token id (the ERC-1155 tests use another).
export async function act(h: World, by: PrivateKeyAccount, action = "levelUp", id = TOKEN_ID): Promise<Response> {
  return h.post(`/wallet-pass/${id}/actions/${action}`, {}, proof(await signChallenge(h, by, id, action)));
}
export async function rotation(h: World, by: PrivateKeyAccount, id = TOKEN_ID): Promise<Response> {
  return h.post(`/wallet-pass/${id}/rotate`, {}, proof(await signChallenge(h, by, id, "rotate")));
}
export async function acquire(h: World, by: PrivateKeyAccount, id = TOKEN_ID): Promise<{ res: Response; body: Record<string, any> }> {
  const res = await h.get(`/wallet-pass/${id}`, proof(await signChallenge(h, by, id)));
  return { res, body: (await res.clone().json()) as Record<string, any> };
}

/// What a refusal of the kind item 3 is about looks like: retryable, and
///  never a verdict on the account.
export async function expectReadFailed(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBeTruthy();
  expect(((await res.json()) as { error: string }).error).toBe("read_failed");
}
export async function expectNotOwner(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  expect(((await res.json()) as { error: string }).error).toBe("not_owner");
}

/// The pushes that told the card with `serial` it was superseded.
export const voided = (h: World, serial: string) => h.notified.filter((n) => n.ctx.content.serial === serial && n.ctx.content.voided === true);
