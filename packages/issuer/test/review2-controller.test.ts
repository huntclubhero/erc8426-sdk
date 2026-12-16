// Review round 2 (2026-12-07): contract accounts whose controller changes,
// at the level of the issuer with a chain the test steers. Regression tests
// for what was fixed, and tests of the limits that are documented (titled
// DOCUMENTED LIMIT, with the sentence that documents each).
import { describe, expect, it } from "vitest";
import { getAddress, isAddressEqual, recoverMessageAddress, type Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { tokenRef, type TokenRef } from "@erc8426/core";
import {
  erc6551Controller,
  memoryStores,
  publicClientChainReader,
  type ControllerReader,
  type CreateIssuerOptions,
  type PassRecord,
  type SignatureVerifier,
} from "@erc8426/issuer";

import { CONTRACT, FakeChain, TOKEN_ID, buildHarness, claim, issuePassTo, newSigner, proof, signChallenge, type Harness } from "./helpers.js";

const ID = "77";

/// Contract accounts the test steers: who controls each account now (the
///  key that signs for it), every controller read that was asked for, and a
///  verifier that accepts an account's own key or its controller's, as an
///  ERC-1271 check that follows the controller does.
function controllers() {
  const now = new Map<string, Address | null>();
  const reads: { account: Address; blockNumber?: bigint }[] = [];
  const readController: ControllerReader = async (account, at) => {
    reads.push({ account, ...(at.blockNumber === undefined ? {} : { blockNumber: at.blockNumber }) });
    return now.get(account.toLowerCase()) ?? null;
  };
  const verifier: SignatureVerifier = {
    async verify({ address, message, signature }) {
      const signer = await recoverMessageAddress({ message, signature });
      const controller = now.get(address.toLowerCase());
      return isAddressEqual(signer, address) || (controller != null && isAddressEqual(signer, controller));
    },
  };
  return { set: (account: Address, controller: Address | null) => void now.set(account.toLowerCase(), controller), reads, readController, verifier };
}

/// Claim the gated manifest for `account` with a proof `signer` signed: a
///  contract account's claim when `signer` is not `account`'s own key.
async function claimAs(h: Harness, account: Address, signer: PrivateKeyAccount, tokenId = TOKEN_ID): Promise<Response> {
  const res = await h.get(`/wallet-pass/${tokenId}/challenge?address=${account}`);
  expect(res.status).toBe(200);
  const { message } = (await res.json()) as { message: string };
  return h.get(`/wallet-pass/${tokenId}`, proof({ message, signature: await signer.signMessage({ message }) }));
}

/// As in erc1155.test.ts: balances per id and account, no block to name.
class FakeChain1155 extends FakeChain {
  balances = new Map<string, bigint>();
  setBalance(id: string, account: Address, balance: bigint): void {
    this.balances.set(`${id}:${account.toLowerCase()}`, balance);
  }
  async balanceOf(token: TokenRef, account: Address): Promise<bigint> {
    this.reads++;
    return this.balances.get(`${token.tokenId}:${account.toLowerCase()}`) ?? 0n;
  }
  override async ownerOf(): Promise<Address | null> {
    throw new Error("ownerOf must never be read under the ERC-1155 binding");
  }
}

/// An ERC-721 chain stand-in that names its head, as a `latest` reader does.
class FakeChainWithHead extends FakeChain {
  head = 100n;
  async blockNumber(): Promise<bigint> {
    return this.head;
  }
}

/// The same, naming its head as a `latest` reader does. From 0.9.0 a read of
///  control retires a pass only where it can be placed after the read that
///  is held, which takes a head (control-unplaced.test.ts has the reader
///  that names none: nothing is retired there).
class FakeChain1155WithHead extends FakeChain1155 {
  head = 100n;
  async blockNumber(): Promise<bigint> {
    return this.head;
  }
}

type H1155 = Harness & { chain: FakeChain1155 };
function harness1155(overrides: Partial<CreateIssuerOptions>, chain: FakeChain1155 = new FakeChain1155()): H1155 {
  const h = buildHarness({
    standard: "erc1155",
    chain,
    render: (ctx) => ({
      serial: ctx.serial,
      organizationName: "Example",
      description: ctx.dark ? "dark" : ctx.superseded ? "superseded" : "live",
      title: "Member",
      links: Object.entries(ctx.links).map(([key, url]) => ({ key, label: key, url })),
    }),
    ...overrides,
  });
  return { ...h, chain };
}
const signedOnly: Partial<CreateIssuerOptions> = {
  actions: { levelUp: { description: "Level up", execute: () => ({ ok: true }) } },
  capability: { enabled: false },
};
const recordOf = (h: Harness, account: Address, id = ID): Promise<PassRecord | null> => h.issuer.stores.passes.get(`${id}:${account.toLowerCase()}`);
const live = (h: Harness, serial: string) => h.notified.filter((n) => n.ctx.content.serial === serial && n.ctx.content.voided !== true);
const voided = (h: Harness, serial: string) => h.notified.filter((n) => n.ctx.content.serial === serial && n.ctx.content.voided === true);

describe("ERC-1155: checkHoldings and onTransfer take the controller read before reviving or refreshing a pass", () => {
  it("a dark pass whose account changed hands is not revived by checkHoldings: it is retired, and the old card is told it was superseded", async () => {
    const c = controllers();
    const h = harness1155({ ...signedOnly, verifier: c.verifier, contractAccounts: { readController: c.readController } }, new FakeChain1155WithHead());
    expect(h.issuer.config.lostEntitlement).toBe("dark");
    const account = newSigner().address;
    const alice = newSigner();
    const bob = newSigner();
    h.chain.setBalance(ID, account, 1n);
    c.set(account, alice.address);
    expect((await claimAs(h, account, alice, ID)).status).toBe(200);
    const issued = (await recordOf(h, account))!;
    expect(issued.controller).toBe(alice.address);

    // The unit leaves: the card on Alice's phone goes dark.
    h.chain.setBalance(ID, account, 0n);
    expect((await h.issuer.checkHoldings(ID)).dark).toEqual([account]);

    // Alice sells the account to Bob, and a unit comes back to the account.
    c.set(account, bob.address);
    h.chain.setBalance(ID, account, 1n);
    c.reads.length = 0;
    h.notified.length = 0;
    const summary = await h.issuer.checkHoldings(ID);

    expect(summary.revived).toEqual([]);
    expect(summary.retired).toEqual([account]);
    expect(c.reads.length).toBeGreaterThan(0);
    const after = (await recordOf(h, account))!;
    expect(after.serial).not.toBe(issued.serial);
    expect(after.lastIssuedTo).toBeNull();
    expect(live(h, issued.serial)).toEqual([]);
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
    expect(h.errors).toEqual([]);
  });

  it("under the same controller the dark pass still comes back on its card", async () => {
    const c = controllers();
    const h = harness1155({ ...signedOnly, verifier: c.verifier, contractAccounts: { readController: c.readController } });
    const account = newSigner().address;
    const alice = newSigner();
    h.chain.setBalance(ID, account, 1n);
    c.set(account, alice.address);
    await claimAs(h, account, alice, ID);
    const issued = (await recordOf(h, account))!;
    h.chain.setBalance(ID, account, 0n);
    await h.issuer.checkHoldings(ID);
    h.chain.setBalance(ID, account, 1n);
    h.notified.length = 0;
    expect((await h.issuer.checkHoldings(ID)).revived).toEqual([account]);
    expect((await recordOf(h, account))!.serial).toBe(issued.serial);
    expect(live(h, issued.serial).length).toBeGreaterThan(0);
  });

  it("with updateRate off, a transfer that leaves the account holding pushes nothing live to the previous controller's card: the pass is retired", async () => {
    const c = controllers();
    const h = harness1155({ updateRate: false, verifier: c.verifier, contractAccounts: { readController: c.readController } }, new FakeChain1155WithHead());
    const account = newSigner().address;
    const alice = newSigner();
    h.chain.setBalance(ID, account, 2n);
    c.set(account, alice.address);
    expect((await claimAs(h, account, alice, ID)).status).toBe(200);
    const issued = (await recordOf(h, account))!;

    // The account changes hands, then one of its two units moves.
    c.set(account, newSigner().address);
    h.chain.setBalance(ID, account, 1n);
    c.reads.length = 0;
    h.notified.length = 0;
    expect(await h.issuer.onTransfer(ID, account, newSigner().address)).toBe(true);

    expect(c.reads.length).toBeGreaterThan(0);
    expect(live(h, issued.serial)).toEqual([]);
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
    expect((await recordOf(h, account))!.lastIssuedTo).toBeNull();
    expect(h.errors).toEqual([]);
  });

  it("the same state through onPassUpdate retires the pass too", async () => {
    const c = controllers();
    const h = harness1155({ ...signedOnly, verifier: c.verifier, contractAccounts: { readController: c.readController } }, new FakeChain1155WithHead());
    const account = newSigner().address;
    const alice = newSigner();
    h.chain.setBalance(ID, account, 1n);
    c.set(account, alice.address);
    await claimAs(h, account, alice, ID);
    h.chain.setBalance(ID, account, 0n);
    await h.issuer.checkHoldings(ID);
    c.set(account, newSigner().address);
    h.chain.setBalance(ID, account, 1n);
    const summary = await h.issuer.onPassUpdate(ID);
    expect(summary.rotated).toEqual([`${ID}:${account}`]);
    expect((await recordOf(h, account))!.lastIssuedTo).toBeNull();
  });

  it("a controller read that fails in checkHoldings changes nothing for that account and is reported as a failed read", async () => {
    const c = controllers();
    let down = false;
    const h = harness1155({
      ...signedOnly,
      verifier: c.verifier,
      contractAccounts: {
        readController: async (account, at) => {
          if (down) throw new Error("rpc unreachable");
          return c.readController(account, at);
        },
      },
    });
    const account = newSigner().address;
    const alice = newSigner();
    h.chain.setBalance(ID, account, 1n);
    c.set(account, alice.address);
    await claimAs(h, account, alice, ID);
    const issued = (await recordOf(h, account))!;
    down = true;
    h.notified.length = 0;
    await expect(h.issuer.checkHoldings(ID)).rejects.toMatchObject({ code: "read_failed" });
    expect((await recordOf(h, account))!.serial).toBe(issued.serial);
    expect(h.notified).toEqual([]);
  });
});

describe("a proven claim by a contract account the pass is already issued to", () => {
  it("rotateOnReclaim: a DARK pass is retired and issued again as a first claim; the card that is out there is superseded, not revived", async () => {
    const c = controllers();
    const h = harness1155({ ...signedOnly, verifier: c.verifier, contractAccounts: { rotateOnReclaim: true } });
    const account = newSigner().address;
    const alice = newSigner();
    const bob = newSigner();
    h.chain.setBalance(ID, account, 1n);
    c.set(account, alice.address);
    await claimAs(h, account, alice, ID);
    const first = (await recordOf(h, account))!.serial;
    // A live pass rotates on a repeat claim (the option at work).
    await claimAs(h, account, alice, ID);
    const second = (await recordOf(h, account))!.serial;
    expect(second).not.toBe(first);

    h.chain.setBalance(ID, account, 0n);
    expect((await h.issuer.checkHoldings(ID)).dark).toEqual([account]);
    // The account is sold while its pass is dark, and a unit comes back.
    c.set(account, bob.address);
    h.chain.setBalance(ID, account, 1n);
    h.notified.length = 0;
    expect((await claimAs(h, account, bob, ID)).status).toBe(200);

    const after = (await recordOf(h, account))!;
    expect(after.serial).not.toBe(second);
    expect(after.lastIssuedTo).toBe(account);
    expect(after.dark).toBeUndefined();
    expect(live(h, second)).toEqual([]);
    expect(voided(h, second).length).toBeGreaterThan(0);
  });

  it("rotateOnReclaim: an account that signs with its own key is not a contract account; its dark pass comes back on the same card", async () => {
    const h = harness1155({ ...signedOnly, contractAccounts: { rotateOnReclaim: true } });
    const eoa = newSigner();
    h.chain.setBalance(ID, eoa.address, 1n);
    await claim(h, eoa, ID);
    const serial = (await recordOf(h, eoa.address))!.serial;
    await claim(h, eoa, ID);
    expect((await recordOf(h, eoa.address))!.serial).toBe(serial);
    h.chain.setBalance(ID, eoa.address, 0n);
    await h.issuer.checkHoldings(ID);
    h.chain.setBalance(ID, eoa.address, 1n);
    expect((await claim(h, eoa, ID)).res.status).toBe(200);
    const after = (await recordOf(h, eoa.address))!;
    expect(after.serial).toBe(serial);
    expect(after.dark).toBeUndefined();
  });

  it("readController that answers null for a contract account: every proven claim rotates (ERC-721 and ERC-1155), and an account's own key never does", async () => {
    for (const standard of ["erc721", "erc1155"] as const) {
      const c = controllers();
      const chain = standard === "erc1155" ? new FakeChain1155() : new FakeChain();
      const h = { ...buildHarness({ standard, chain, verifier: c.verifier, contractAccounts: { readController: async () => null } }), chain };
      const id = standard === "erc1155" ? ID : TOKEN_ID;
      const key = (account: Address) => (standard === "erc1155" ? `${id}:${account.toLowerCase()}` : id);
      const hold = (account: Address) => (chain instanceof FakeChain1155 ? chain.setBalance(id, account, 1n) : chain.setOwner(id, account));

      const account = newSigner().address;
      const signerOfAccount = newSigner();
      c.set(account, signerOfAccount.address);
      hold(account);
      expect((await claimAs(h, account, signerOfAccount, id)).status).toBe(200);
      const first = (await h.issuer.stores.passes.get(key(account)))!;
      expect(first.controller).toBeNull();
      h.notified.length = 0;
      expect((await claimAs(h, account, signerOfAccount, id)).status).toBe(200);
      const second = (await h.issuer.stores.passes.get(key(account)))!;
      expect(second.serial).not.toBe(first.serial);
      expect(voided(h, first.serial).length).toBeGreaterThan(0);

      // An externally owned account under the same issuer: nothing rotates.
      const eoa = newSigner();
      const eoaId = standard === "erc1155" ? id : "9";
      if (chain instanceof FakeChain1155) chain.setBalance(eoaId, eoa.address, 1n);
      else chain.setOwner(eoaId, eoa.address);
      await claim(h, eoa, eoaId);
      const eoaKey = standard === "erc1155" ? `${eoaId}:${eoa.address.toLowerCase()}` : eoaId;
      const before = (await h.issuer.stores.passes.get(eoaKey))!.serial;
      await claim(h, eoa, eoaId);
      expect((await h.issuer.stores.passes.get(eoaKey))!.serial).toBe(before);
    }
  });

  it("isContractAccount narrows it: an account it answers false for is not rotated", async () => {
    const c = controllers();
    const h = buildHarness({ verifier: c.verifier, contractAccounts: { rotateOnReclaim: true, isContractAccount: async () => false } });
    const account = newSigner().address;
    const signerOfAccount = newSigner();
    c.set(account, signerOfAccount.address);
    h.chain.setOwner(TOKEN_ID, account);
    await claimAs(h, account, signerOfAccount);
    const serial = (await h.issuer.stores.passes.get(TOKEN_ID))!.serial;
    await claimAs(h, account, signerOfAccount);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.serial).toBe(serial);
  });
});

describe("DOCUMENTED LIMIT: where the block test for a controller read does not hold", () => {
  const PARENT = getAddress("0x00000000000000000000000000000000000000a1");

  /// controller.ts, erc6551Controller: "Reads on ANOTHER chain
  ///  (`otherChains`) are never at a named block: a block of the home chain
  ///  names nothing there. The issuer's test that a node which lags cannot
  ///  take a pass away covers the home chain only."
  it("erc6551Controller with otherChains: a node of the OTHER chain that lags behind the sale retires the new controller's pass", async () => {
    const tba = newSigner();
    const alice = newSigner().address;
    const bob = newSigner().address;
    let parentOwner = alice;
    let otherChainLags = false;
    // Home chain (id 1): the account answers token() = (chain 10, PARENT, 1) at any block.
    const home = {
      chain: { id: 1 },
      readContract: async (p: { address: Address; functionName: string }) => {
        if (p.functionName === "token" && p.address.toLowerCase() === tba.address.toLowerCase()) return [10n, PARENT, 1n];
        return null;
      },
    };
    // Chain 10: the parent collection. A lagging node still names the seller.
    const other = {
      readContract: async (p: { functionName: string }) => (p.functionName === "ownerOf" ? (otherChainLags ? alice : parentOwner) : null),
    };
    const chain = new FakeChainWithHead();
    const h = buildHarness({ chain, contractAccounts: { readController: erc6551Controller(home, { otherChains: { 10: other } }) } });
    chain.setOwner(TOKEN_ID, tba.address);

    chain.head = 100n;
    expect((await claim(h, tba)).res.status).toBe(200);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.controller).toBe(alice);

    // The parent token is sold on chain 10. The new controller claims on a node at the head.
    parentOwner = bob;
    chain.head = 110n;
    expect((await claim(h, tba)).res.status).toBe(200);
    const bobs = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(bobs.controller).toBe(bob);
    expect(bobs.issuedAtBlock).toBe("110");
    const link = new URL((await h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;

    // One request is answered, for the parent's ownerOf, by a chain 10 node behind the sale.
    chain.head = 111n;
    otherChainLags = true;
    h.notified.length = 0;
    const res = await h.post(link);
    otherChainLags = false;
    expect(res.status).toBe(409);

    // The limit: the new controller's pass is retired, and they claim again.
    const after = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(after.serial).not.toBe(bobs.serial);
    expect(after.lastIssuedTo).toBeNull();
    expect(voided(h, bobs.serial).length).toBeGreaterThan(0);
    // A request that differs in a byte: the same bytes inside the repeat window get the 409 again (control-changed-repeat.test.ts).
    expect((await h.post(link, { attempt: "later" })).status).toBe(404);
  });

  /// controller.ts, ControllerReader: "A reader that ignores it reads at its
  ///  own tag, and one stale answer then retires the current controller's
  ///  pass."
  it("a reader that ignores blockNumber: one node behind the claim retires the new controller's pass", async () => {
    const account = newSigner();
    const alice = newSigner().address;
    const bob = newSigner().address;
    let lagging = false;
    let controller = alice;
    const chain = new FakeChainWithHead();
    const h = buildHarness({ chain, contractAccounts: { readController: async () => (lagging ? alice : controller) } });
    chain.setOwner(TOKEN_ID, account.address);
    chain.head = 100n;
    await claim(h, account);
    controller = bob;
    chain.head = 110n;
    await claim(h, account);
    const bobs = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(bobs.controller).toBe(bob);
    const link = new URL((await h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;

    chain.head = 111n;
    lagging = true;
    expect((await h.post(link)).status).toBe(409);
    lagging = false;
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.lastIssuedTo).toBeNull();
    // A request that differs in a byte: the same bytes inside the repeat window get the 409 again (control-changed-repeat.test.ts).
    expect((await h.post(link, { attempt: "later" })).status).toBe(404);
  });

  it("a reader that honours blockNumber: the same lagging node takes nothing (the head it names is behind the pass's date)", async () => {
    const account = newSigner();
    const alice = newSigner().address;
    const bob = newSigner().address;
    const chain = new FakeChainWithHead();
    // The state of the controller by block: Alice until 105, Bob from then on.
    const at = (block: bigint | undefined, head: bigint) => ((block ?? head) < 105n ? alice : bob);
    let nodeHead = 100n;
    const h = buildHarness({ chain, contractAccounts: { readController: async (_account, { blockNumber }) => at(blockNumber, nodeHead) } });
    chain.setOwner(TOKEN_ID, account.address);
    chain.head = 100n;
    await claim(h, account);
    nodeHead = 110n;
    chain.head = 110n;
    await claim(h, account);
    const bobs = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(bobs.controller).toBe(bob);
    const link = new URL((await h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;

    // One request reaches a node whose head is 101: it names 101 and reads Alice there.
    nodeHead = 101n;
    chain.head = 101n;
    expect((await h.post(link)).status).toBe(503);
    nodeHead = 111n;
    chain.head = 111n;
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.serial).toBe(bobs.serial);
    expect((await h.post(link)).status).toBe(200);
  });
});

describe("DOCUMENTED LIMIT: readController turned on over a pass that has no block", () => {
  /// controller.ts, ContractAccountsConfig.readController: "A pass issued
  ///  before the option was set holds no read of control, and nothing is
  ///  compared with nothing: its links and its file go on working, and no
  ///  pass update or holdings check takes it. Its account's next claim is
  ///  where the read begins to be held".
  ///  Through 0.8.1 this pass was refused on every use (403) and not retired.
  ///  A pass that HOLDS a read of control and no block is the one that is
  ///  refused on every use now, as control_changed: control-unplaced.test.ts.
  it("with a reader that names blocks, such a pass is compared with nothing on its next uses, not retired, and replaced by its holder's next claim", async () => {
    const stores = memoryStores();
    // Issued without the option, through a reader that named no block: the
    // record carries no block, as one from a version before passes were dated.
    const before = buildHarness({ stores });
    const account = newSigner();
    const links = await issuePassTo(before, account);
    const issued = (await stores.passes.get(TOKEN_ID))!;
    expect(issued.controller).toBeUndefined();
    expect(issued.issuedAtBlock).toBeUndefined();

    const c = controllers();
    c.set(account.address, newSigner().address);
    const chain = new FakeChainWithHead();
    chain.head = 500n;
    chain.setOwner(TOKEN_ID, account.address);
    const h = buildHarness({ stores, chain, contractAccounts: { readController: c.readController } });

    for (let use = 0; use < 3; use++) expect((await h.post(links.feed!, { attempt: String(use) })).status).toBe(200);
    expect((await h.issuer.onPassUpdate(TOKEN_ID)).rotated).toEqual([]);
    const after = (await stores.passes.get(TOKEN_ID))!;
    expect(after.serial).toBe(issued.serial);
    expect(after.lastIssuedTo).toBe(account.address);
    expect(voided(h, issued.serial)).toEqual([]);
    expect(h.executed.length).toBe(3);

    // Its holder's next claim replaces it: new serial, the old one superseded, a link that works.
    expect((await claim(h, account)).res.status).toBe(200);
    const claimed = (await stores.passes.get(TOKEN_ID))!;
    expect(claimed.serial).not.toBe(issued.serial);
    expect(voided(h, issued.serial).length).toBeGreaterThan(0);
    expect((await h.post(links.feed!)).status).toBe(404);
    const link = new URL((await h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;
    expect((await h.post(link)).status).toBe(200);
  });
});

describe("erc6551Controller: the block its reads are taken at", () => {
  const TBA = getAddress("0x00000000000000000000000000000000000000b1");
  const PARENT = getAddress("0x00000000000000000000000000000000000000a1");
  const OWNER = getAddress("0x00000000000000000000000000000000000000c1");
  function recordingClient() {
    const calls: { functionName: string; blockTag?: string; blockNumber?: bigint }[] = [];
    const client = {
      chain: { id: 1 },
      readContract: async (p: { address: Address; functionName: string; blockTag?: string; blockNumber?: bigint }) => {
        calls.push({ functionName: p.functionName, ...(p.blockTag ? { blockTag: p.blockTag } : {}), ...(p.blockNumber !== undefined ? { blockNumber: p.blockNumber } : {}) });
        if (p.functionName === "token") return p.address === TBA ? [1n, PARENT, 1n] : null;
        return p.address === PARENT ? OWNER : TBA;
      },
    };
    return { client, calls };
  }

  // Three reads through 0.8.1. From 0.9.0 the holder of the bound token is
  // asked for its owners as well (control-holder-read.test.ts).
  it("the blockTag option puts every plain read at that tag; a named block wins over it; a token bound account costs four reads", async () => {
    const { client, calls } = recordingClient();
    const read = erc6551Controller(client, { blockTag: "finalized" });
    expect(await read(TBA, {})).toBe(OWNER);
    expect(calls).toEqual([
      { functionName: "token", blockTag: "finalized" },
      { functionName: "ownerOf", blockTag: "finalized" },
      { functionName: "token", blockTag: "finalized" },
      { functionName: "getOwners", blockTag: "finalized" },
    ]);
    calls.length = 0;
    expect(await read(TBA, { blockNumber: 7n })).toBe(OWNER);
    expect(calls).toEqual([
      { functionName: "token", blockNumber: 7n },
      { functionName: "ownerOf", blockNumber: 7n },
      { functionName: "token", blockNumber: 7n },
      { functionName: "getOwners", blockNumber: 7n },
    ]);
  });

  /// controller.ts, Erc6551ControllerOptions.blockTag: "the issuer cannot
  ///  pass its tag to a reader it was handed".
  it("DOCUMENTED LIMIT: without the option the reads carry no tag, whatever the issuer's own blockTag", async () => {
    const { client, calls } = recordingClient();
    const reader = publicClientChainReader(client, { blockTag: "finalized" });
    expect(await reader.ownerOf(tokenRef(1, CONTRACT, "1"))).toBe(TBA);
    expect(calls).toEqual([{ functionName: "ownerOf", blockTag: "finalized" }]);
    calls.length = 0;
    expect(await erc6551Controller(client)(TBA, {})).toBe(OWNER);
    expect(calls).toEqual([{ functionName: "token" }, { functionName: "ownerOf" }, { functionName: "token" }, { functionName: "getOwners" }]);
  });
});

describe("ERC-721 pass update after a controller change", () => {
  it("pushes the old serial as superseded and nothing live", async () => {
    const c = controllers();
    // A reader that names its head: the change can then be placed after the
    // read that is held (see FakeChain1155WithHead).
    const chain = new FakeChainWithHead();
    const h = { ...buildHarness({ chain, contractAccounts: { readController: c.readController } }), chain };
    const account = newSigner();
    c.set(account.address, newSigner().address);
    await issuePassTo(h, account);
    const issued = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    c.set(account.address, newSigner().address);
    h.notified.length = 0;
    const summary = await h.issuer.onPassUpdate(TOKEN_ID);
    expect(summary.rotated).toEqual([TOKEN_ID]);
    expect(h.notified.length).toBeGreaterThan(0);
    expect(h.notified.every((n) => n.ctx.content.serial === issued.serial && n.ctx.content.voided === true && (n.ctx.content.links ?? []).length === 0)).toBe(true);
  });
});

/// A claim by another party is held to the block the current pass is dated
///  with (`refuseIfBehind`): a seller whose claim is answered by a node that
///  has not seen the sale is refused, and the buyer's pass stands. A ROTATE
///  request takes the pass as well (the installed pass is superseded, its
///  links and URLs die), so it is held to the same block. Through 0.6 it was
///  held to nothing: the same seller through the same node rotated the
///  buyer's pass.
describe("a rotate request is held to the block the pass is dated with, as a claim is", () => {
  it("a seller answered by a node behind the sale is refused the claim and the rotation alike (503), and the buyer's installed pass stands", async () => {
    const chain = new FakeChainWithHead();
    const h = buildHarness({ chain });
    const seller = newSigner();
    const buyer = newSigner();
    chain.head = 100n;
    chain.setOwner(TOKEN_ID, seller.address);
    expect((await claim(h, seller)).res.status).toBe(200);
    // The sale, and the buyer's claim on a node at the head.
    chain.head = 110n;
    chain.setOwner(TOKEN_ID, buyer.address);
    expect((await claim(h, buyer)).res.status).toBe(200);
    const buyers = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(buyers.lastIssuedTo).toBe(buyer.address);
    expect(buyers.issuedAtBlock).toBe("110");
    const buyerLink = new URL((await h.issuer.capabilityLinksFor(TOKEN_ID)).feed!).pathname;

    // A node that has not reached the sale: its head is 105 and the seller still owns.
    chain.head = 105n;
    chain.setOwner(TOKEN_ID, seller.address);
    const refused = await claim(h, seller);
    expect(refused.res.status).toBe(503);
    expect(refused.body.error).toBe("read_failed");

    h.notified.length = 0;
    const rotate = await signChallenge(h, seller, TOKEN_ID, "rotate");
    const res = await h.post(`/wallet-pass/${TOKEN_ID}/rotate`, {}, proof(rotate));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("read_failed");
    expect(res.headers.get("Retry-After")).toBeTruthy();

    // Back at the head: the buyer's pass is the one that was issued, nothing was pushed, and the link acts.
    chain.head = 111n;
    chain.setOwner(TOKEN_ID, buyer.address);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.serial).toBe(buyers.serial);
    expect(h.notified).toEqual([]);
    expect((await h.post(buyerLink)).status).toBe(200);
    // At the head the seller is simply not the owner.
    const late = await signChallenge(h, seller, TOKEN_ID, "rotate");
    expect((await h.post(`/wallet-pass/${TOKEN_ID}/rotate`, {}, proof(late))).status).toBe(403);
  });

  it("the holder's own rotate request at the head goes through, and so does one through a reader that names no block", async () => {
    const chain = new FakeChainWithHead();
    const h = buildHarness({ chain });
    const holder = newSigner();
    chain.setOwner(TOKEN_ID, holder.address);
    expect((await claim(h, holder)).res.status).toBe(200);
    const first = (await h.issuer.stores.passes.get(TOKEN_ID))!.serial;
    chain.head = 101n;
    expect((await h.post(`/wallet-pass/${TOKEN_ID}/rotate`, {}, proof(await signChallenge(h, holder, TOKEN_ID, "rotate")))).status).toBe(200);
    const second = (await h.issuer.stores.passes.get(TOKEN_ID))!.serial;
    expect(second).not.toBe(first);

    const plain = buildHarness();
    plain.chain.setOwner(TOKEN_ID, holder.address);
    expect((await claim(plain, holder)).res.status).toBe(200);
    expect((await plain.post(`/wallet-pass/${TOKEN_ID}/rotate`, {}, proof(await signChallenge(plain, holder, TOKEN_ID, "rotate")))).status).toBe(200);
  });
});

describe("a rotate request under the ERC-1155 binding", () => {
  /// Balances per id and account, and a head the reader names.
  class FakeChain1155WithHead extends FakeChain1155 {
    head = 100n;
    async blockNumber(): Promise<bigint> {
      return this.head;
    }
  }

  it("the holder's own rotate request goes through and touches no other holder of the id; one answered behind the block its pass is dated with is 503", async () => {
    const chain = new FakeChain1155WithHead();
    const h = { ...buildHarness({ standard: "erc1155", chain }), chain };
    const holder = newSigner();
    const other = newSigner();
    chain.setBalance(ID, holder.address, 1n);
    chain.setBalance(ID, other.address, 1n);
    chain.head = 110n;
    expect((await claim(h, holder, ID)).res.status).toBe(200);
    expect((await claim(h, other, ID)).res.status).toBe(200);
    const mine = (await recordOf(h, holder.address))!;
    const theirs = (await recordOf(h, other.address))!;
    expect(mine.issuedAtBlock).toBe("110");

    // A node whose head is behind the holder's own claim: refused, nothing rotated.
    chain.head = 105n;
    const behind = await h.post(`/wallet-pass/${ID}/rotate`, {}, proof(await signChallenge(h, holder, ID, "rotate")));
    expect(behind.status).toBe(503);
    expect(((await behind.json()) as { error: string }).error).toBe("read_failed");
    expect((await recordOf(h, holder.address))!.serial).toBe(mine.serial);

    // At the head: rotated, the old serial superseded, the other holder untouched.
    chain.head = 111n;
    h.notified.length = 0;
    expect((await h.post(`/wallet-pass/${ID}/rotate`, {}, proof(await signChallenge(h, holder, ID, "rotate")))).status).toBe(200);
    expect((await recordOf(h, holder.address))!.serial).not.toBe(mine.serial);
    expect(voided(h, mine.serial).length).toBeGreaterThan(0);
    expect((await recordOf(h, other.address))!.serial).toBe(theirs.serial);
    expect(voided(h, theirs.serial)).toEqual([]);
  });

  it("an account that no longer holds is refused (403), whatever head is named", async () => {
    const chain = new FakeChain1155WithHead();
    const h = { ...buildHarness({ standard: "erc1155", chain }), chain };
    const seller = newSigner();
    chain.setBalance(ID, seller.address, 1n);
    expect((await claim(h, seller, ID)).res.status).toBe(200);
    chain.setBalance(ID, seller.address, 0n);
    chain.head = 120n;
    const res = await h.post(`/wallet-pass/${ID}/rotate`, {}, proof(await signChallenge(h, seller, ID, "rotate")));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("not_owner");
  });
});
