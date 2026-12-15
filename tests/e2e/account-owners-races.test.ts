// SPDX-License-Identifier: MIT
// Two requests about one pass at the same moment, on several instances over
// one store, with nodes that lag. One request is stopped between its last look
// and its write while another runs whole. Every test states what should
// happen. From an independent review of an earlier design; most of them are
// red on 0.7.0 too, where the later write won.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { concat, concatHex, createPublicClient, createWalletClient, custom, encodeAbiParameters, encodeFunctionData, getAddress, hashMessage, hashTypedData, http, keccak256, pad, parseAbi, toHex, zeroAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { verifyHash } from "viem/actions";
import { proofHeaders, type PassContext, type PassFileProvider } from "@erc8426/core";
import { anyOf, contractAccountController, createIssuer, delegateRegistry, erc6551Controller, memoryStores, ownerOnly, passRecordKey, publicClientChainReader, publicClientSignatureVerifier, type CreateIssuerOptions, type Issuer, type IssuerStores, type SignatureVerifier, type PassRecord } from "@erc8426/issuer";

import { ROOT, deploy, newActor, send, startAnvil, type Actor, type Chain } from "./harness.js";
import { SAFE_CODE } from "./safe.js";

let chain: Chain;
let deployer: Actor;
beforeAll(async () => {
  chain = await startAnvil();
  deployer = await newActor(chain);
  for (const c of Object.values(SAFE_CODE)) await chain.testClient.setCode({ address: c.address, bytecode: c.code });
}, 120_000);
afterAll(async () => void (await chain?.stop()));

const preview: PassFileProvider = { format: "preview", passFile: async (ctx: PassContext) => ({ body: JSON.stringify(ctx.content), contentType: "application/json" }) };
const head = () => chain.publicClient.getBlockNumber({ cacheTime: 0 });
const actors = (n: number) => Promise.all(Array.from({ length: n }, () => newActor(chain)));
type Sign = (message: string) => Promise<Hex>;

// ---- Safe 1.4.1, as in account-owners.test.ts ----
const safeAbi = parseAbi([
  "function setup(address[] owners,uint256 threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address paymentReceiver)",
  "function createProxyWithNonce(address singleton,bytes initializer,uint256 salt) returns (address)",
  "function removeOwner(address prev,address owner,uint256 threshold)",
  "function getOwners() view returns (address[])",
]);
const FIRST = "0x0000000000000000000000000000000000000001" as const;
let salt = 1000n;
async function newSafe(owners: Actor[]) {
  const initializer = encodeFunctionData({ abi: safeAbi, functionName: "setup", args: [owners.map((o) => o.address), 1n, zeroAddress, "0x", SAFE_CODE.handler141.address, zeroAddress, 0n, zeroAddress] });
  const { result, request } = await chain.publicClient.simulateContract({ account: deployer.account, address: SAFE_CODE.factory141.address, abi: safeAbi, functionName: "createProxyWithNonce", args: [SAFE_CODE.safe141.address, initializer, ++salt] });
  await chain.publicClient.waitForTransactionReceipt({ hash: await deployer.wallet.writeContract(request as never) });
  const address = getAddress(result);
  await chain.testClient.setBalance({ address, value: 10n ** 20n });
  await chain.testClient.impersonateAccount({ address });
  const self = createWalletClient({ account: address, chain: chain.publicClient.chain!, transport: http(chain.rpcUrl) });
  const hashFor = (message: string) => ({ domain: { chainId: chain.publicClient.chain!.id, verifyingContract: address }, types: { SafeMessage: [{ name: "message", type: "bytes" }] }, primaryType: "SafeMessage", message: { message: hashMessage(message) } }) as const;
  return {
    address,
    async remove(owner: Actor) {
      const list = (await chain.publicClient.readContract({ address, abi: safeAbi, functionName: "getOwners" })) as readonly Address[];
      const i = list.findIndex((o) => o.toLowerCase() === owner.address.toLowerCase());
      const receipt = await chain.publicClient.waitForTransactionReceipt({ hash: await self.writeContract({ address, abi: safeAbi as Abi, functionName: "removeOwner", args: [i === 0 ? FIRST : list[i - 1], owner.address, 1n] }) });
      if (receipt.status !== "success") throw new Error("removeOwner reverted");
    },
    by: (o: Actor): Sign => (message) => o.account.signTypedData(hashFor(message)).then((s) => concat([s])),
    /// What SignMessageLib writes: the message is approved on chain, the signature is empty.
    approved: (): Sign => async (message) => {
      const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [hashTypedData(hashFor(message)), 7n]));
      await chain.testClient.setStorageAt({ address, index: slot, value: pad(toHex(1n)) });
      await chain.testClient.mine({ blocks: 1 });
      return "0x";
    },
  };
}
// ---- A token bound account, as in account-owners.test.ts ----
async function newBound(owner: Actor) {
  const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
  await send(chain, deployer, parent.address, parent.abi, "mint", [owner.address]);
  const bound = await deploy(chain, deployer, "MockTokenBoundAccount", [parent.address, 1n]);
  return {
    address: getAddress(bound.address),
    abi: bound.abi,
    parent,
    sell: async (from: Actor, to: Address) => void (await send(chain, from, parent.address, parent.abi, "transferFrom", [from.address, to, 1n])),
    by: (who: Actor): Sign => (message) => who.account.signMessage({ message }),
  };
}

/// A store whose writes can be stopped, to let another request run whole
///  between one request's last look and its write:
///   - `put`: a record is about to be written over the one that was read.
///   - `claimed`: the same, for a record that is issued to somebody.
///  A test whose hook is never reached hangs or fails on what the hook was to
///  fill in; it cannot pass.
type Hooked = IssuerStores & { passes: IssuerStores["passes"] & { claimed(record: PassRecord): Promise<void> } };
function hookable(base: IssuerStores): Hooked {
  const wrote = new WeakMap<PassRecord, boolean>();
  const readAs = new WeakMap<PassRecord, PassRecord>();
  const passes: Hooked["passes"] = {
    ...base.passes,
    create: (record) => base.passes.create!(record),
    claimed: async () => {},
    put: async (record) => void wrote.set(record, await base.passes.replace!(record, readAs.get(record)!)),
    replace: async (record, read) => {
      readAs.set(record, read);
      if (record.lastIssuedTo !== null) await passes.claimed(record);
      await passes.put(record);
      return wrote.get(record)!;
    },
  };
  return { nonces: base.nonces, links: { ...base.links }, passes };
}

// ---- Several issuer instances over one store, each with its own node ----
type Standard = "erc721" | "erc1155";
interface Served {
  status: number;
  download?: string;
  link?: string;
}
interface Instance {
  issuer: Issuer;
  /// Every read of this instance is taken in the state of this block.
  node: { behind: bigint | null; down: boolean };
  /// This instance's own view of the shared store, to stop one call in.
  stores: Hooked;
  claim(account: Address, sign: Sign): Promise<Served>;
  tap(link: string): Promise<number>;
  get(download: string): Promise<number>;
}
async function shared(standard: Standard, holder: Address, options: Partial<CreateIssuerOptions>) {
  const base = memoryStores();
  const id = standard === "erc721" ? 1n : 77n;
  const collection =
    standard === "erc721"
      ? await deploy(chain, deployer, "PetPass", ["https://pass.example/wallet-pass/", deployer.address, 259_200n])
      : await deploy(chain, deployer, "SwapOnRedeemTicket", ["https://meta.example/{id}.json", "https://pass.example/wallet-pass/", deployer.address]);
  await send(chain, deployer, collection.address, collection.abi, "mint", standard === "erc721" ? [holder] : [holder, id, 1n]);
  const acted: Address[] = [];
  const instance = (more: Partial<CreateIssuerOptions> = {}): Instance => {
    const node: Instance["node"] = { behind: null, down: false };
    const stores = hookable(base);
    const control = contractAccountController(chain.publicClient);
    const reader = publicClientChainReader(chain.publicClient);
    const real = publicClientSignatureVerifier(chain.publicClient, { counterfactual: false });
    const issuer = createIssuer({
      domain: "pass.example",
      baseUrl: "https://pass.example",
      chainId: chain.publicClient.chain!.id,
      contract: collection.address,
      standard,
      mode: "gated",
      repeat: false,
      rateLimit: false as never,
      capability: { enabled: true },
      linkSecret: "review-link-secret-0123456789-0123456789-0123456789",
      stores,
      publicClient: chain.publicClient,
      chain: {
        ...reader,
        blockNumber: async () => node.behind ?? reader.blockNumber!(),
        ownerOf: (t, b) => reader.ownerOf(t, b ?? node.behind ?? undefined),
        balanceOf: (t, a, b) => reader.balanceOf!(t, a, b ?? node.behind ?? undefined),
      },
      verifier: {
        verify: async (i) => {
          if (node.down) throw new Error("no answer");
          return real.verify(node.behind === null ? i : { ...i, blockNumber: i.blockNumber !== undefined && i.blockNumber < node.behind ? i.blockNumber : node.behind });
        },
      },
      providers: [preview],
      actions: { stamp: { description: "Stamp", capability: true, bound: "Idempotent; moves no value", execute: ({ account }) => (acted.push(account), { ok: true }) } },
      render: ({ serial, links }) => ({ serial, organizationName: "O", description: "D", title: "T", links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })) }),
      onError: () => {},
      ...options,
      ...(options.contractAccounts === OWNERS ? { contractAccounts: { readController: (account, { blockNumber: b }) => control(account, node.behind !== null && (b === undefined || b > node.behind) ? { blockNumber: node.behind } : b === undefined ? {} : { blockNumber: b }) } } : {}),
      ...more,
    });
    return {
      issuer,
      node,
      stores,
      async claim(account, sign) {
        const { message } = await issuer.issueChallenge({ tokenId: id, account });
        const signature = await sign(message);
        const res = await issuer.handler(new Request(issuer.passUri(id), { headers: proofHeaders({ message, signature }) }));
        if (res.status !== 200) return { status: res.status };
        const body = (await res.json()) as { formats: { preview: string } };
        return { status: 200, download: body.formats.preview };
      },
      tap: async (link) => (await issuer.handler(new Request(link, { method: "POST" }))).status,
      get: async (download) => (await issuer.handler(new Request(download))).status,
    };
  };
  const key = (account = holder) => (standard === "erc721" ? "1" : `${id}:${account.toLowerCase()}`);
  return {
    id,
    base,
    collection,
    acted,
    instance,
    record: async () => (await base.passes.get(key()))!,
    /// As a version before 0.9.0 retired a pass: no block kept. With the
    ///  block kept, the previous controller's claim through a node behind is
    ///  refused before it writes (older-reads-kept.test.ts), and the write
    ///  that these tests race is never reached.
    async asBefore090() {
      const { lost: _kept, ...record } = (await base.passes.get(key()))!;
      await base.passes.put(record);
    },
    link: async (i: Instance) => (await i.issuer.capabilityLinksFor(id, holder)).stamp!,
  };
}
/// Owners and controllers, read through each instance's own node.
const OWNERS = {} as const;
const READ = { contractAccounts: OWNERS } as const;
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}

describe.each(["erc721", "erc1155"] as const)("previous controller on a lagging node, %s", (standard) => {
  /// The token bound account was sold by Alice to Bob, her pass was retired,
  ///  nobody is issued. `late` is an instance whose node is behind the sale.
  async function afterSale() {
    const [alice, bob] = await actors(2);
    const account = await newBound(alice!);
    const w = await shared(standard, account.address, READ);
    const now = w.instance();
    const late = w.instance();
    const first = await now.claim(account.address, account.by(alice!));
    expect(first.status).toBe(200);
    late.node.behind = await head();
    await account.sell(alice!, bob!.address);
    expect(await now.get(first.download!)).toBe(409);
    expect((await w.record()).lastIssuedTo).toBe(null);
    await w.asBefore090();
    return { alice: alice!, bob: bob!, account, w, now, late };
  }

  it("D1: while the seller's claim is being refused, the buyer's tap must not retire the buyer's pass", async () => {
    const { alice, bob, account, w, now, late } = await afterSale();
    // The interleaving of the existing test: Bob's whole claim runs between
    // Alice's look at the list and her write.
    let bobs: Served | undefined;
    const written = gate();
    const keep = late.stores.passes.claimed;
    late.stores.passes.claimed = async (record) => {
      bobs = await now.claim(account.address, account.by(bob));
      await keep(record);
      written.open();
    };
    const alices = late.claim(account.address, account.by(alice));
    await written.opened;
    // Nothing is held back from here: Bob just uses his pass.
    expect(bobs!.status).toBe(200);
    const serial = (await w.record()).serial;
    const tapped = await now.get(bobs!.download!);
    expect((await alices).status).toBe(503); // She is refused, as intended.
    expect({ tapped, sameSerial: (await w.record()).serial === serial, later: await now.get(bobs!.download!) }).toEqual({ tapped: 200, sameSerial: true, later: 200 });
  }, 60_000);

  it("D2: the seller's record write must not land over the buyer's pass", async () => {
    const { alice, bob, account, w, now, late } = await afterSale();
    let bobs: Served | undefined;
    const put = late.stores.passes.put;
    late.stores.passes.put = async (record) => {
      // Alice's claim has passed every check and is about to be recorded.
      if (!bobs && record.lastIssuedTo !== null) bobs = await now.claim(account.address, account.by(bob));
      await put(record);
    };
    const alices = await late.claim(account.address, account.by(alice));
    expect(bobs!.status).toBe(200);
    expect({ seller: alices.status, buyersPass: await now.get(bobs!.download!) }).toEqual({ seller: 503, buyersPass: 200 });
    void w;
  }, 60_000);
});

describe("previous controller on a lagging node, accounts that are followed in other ways", () => {
  it.each(["erc721", "erc1155"] as const)("D3 (%s): an account whose own key claimed (EIP-7702): a removed signer on a lagging node must not be served its links, nor cost it the pass", async (standard) => {
    const [carol, alice, dave] = await actors(3);
    // Carol's account is delegated to account code that also takes a
    // signature by whoever owns a parent token: Alice, until it is moved.
    const code = await newBound(alice!);
    await chain.testClient.setCode({ address: carol!.address, bytecode: concatHex(["0xef0100", code.address]) });
    const w = await shared(standard, carol!.address, READ);
    const now = w.instance();
    const late = w.instance();
    const first = await now.claim(carol!.address, code.by(alice!));
    expect(first.status).toBe(200);
    late.node.behind = await head();
    await code.sell(alice!, dave!.address);
    expect(await now.get(first.download!)).toBe(409);
    const carols = await now.claim(carol!.address, (message) => carol!.account.signMessage({ message }));
    expect(carols.status).toBe(200);
    expect(await now.get(carols.download!)).toBe(200);
    // No race from here on: one claim after the other.
    expect((await now.claim(carol!.address, code.by(alice!))).status).toBe(401);
    const alices = await late.claim(carol!.address, code.by(alice!));
    expect({ alice: alices.status, sameLinks: alices.download === carols.download, carolsPass: await now.get(carols.download!) }).toEqual({ alice: 503, sameLinks: false, carolsPass: 200 });
  }, 60_000);

  it.each(["erc721", "erc1155"] as const)("D4 (%s): the new controller claims with an on-chain approval (empty signature): the removed owner must not be served the same links", async (standard) => {
    const [alice, bob] = await actors(2);
    const safe = await newSafe([alice!, bob!]);
    const w = await shared(standard, safe.address, READ);
    const now = w.instance();
    const late = w.instance();
    const first = await now.claim(safe.address, safe.by(alice!));
    late.node.behind = await head();
    await safe.remove(alice!);
    expect(await now.get(first.download!)).toBe(409);
    await w.asBefore090();
    let bobs: Served | undefined;
    const keep = late.stores.passes.claimed;
    late.stores.passes.claimed = async (record) => {
      bobs = await now.claim(safe.address, safe.approved());
      await keep(record);
    };
    const alices = await late.claim(safe.address, safe.by(alice!));
    expect(bobs!.status).toBe(200);
    expect({ alice: alices.status, sameLinks: alices.download === bobs!.download, bobsPass: await now.get(bobs!.download!) }).toEqual({ alice: 503, sameLinks: false, bobsPass: 200 });
  }, 60_000);
});

describe("served and not followed", () => {
  it("D6, A DOCUMENTED LIMIT: ERC-721 with delegation, a delegate that is a contract account is served the holder's links and is not followed", async () => {
    const [olga, alice, bob] = await actors(3);
    const delegate = await newBound(alice!);
    const reader = publicClientChainReader(chain.publicClient);
    const results: Record<string, number[]> = {};
    for (const [name, contractAccounts] of Object.entries({ owners: OWNERS, erc6551: { readController: erc6551Controller(chain.publicClient) } })) {
      const w = await shared("erc721", olga!.address, {
        contractAccounts,
        entitlement: anyOf(ownerOnly(), delegateRegistry()),
        chain: { ...reader, checkDelegateForERC721: async ({ to }) => to.toLowerCase() === delegate.address.toLowerCase() },
      });
      const now = w.instance();
      const olgas = await now.claim(olga!.address, (message) => olga!.account.signMessage({ message }));
      const alices = await now.claim(delegate.address, delegate.by(alice!));
      expect(alices).toEqual(olgas);
      results[name] = [];
      const before = await delegateOwner(delegate);
      expect(before).toBe(alice!.address);
      await delegate.sell(alice!, bob!.address);
      results[name]!.push(await now.get(alices.download!), await now.tap(await w.link(now)));
      await delegate.sell(bob!, alice!.address);
    }
    expect(results).toEqual({ owners: [200, 200], erc6551: [200, 200] });
  }, 60_000);

  it.each([true, false])("D7: ERC-721, the token is sold from one contract account to another while both claim (with the reader: %s): the seller must not share the buyer's links", async (read) => {
    const [alice, bob] = await actors(2);
    const seller = await newBound(alice!);
    const buyer = await newBound(bob!);
    const w = await shared("erc721", seller.address, read ? READ : {});
    const one = w.instance();
    const two = w.instance();
    // Nobody lags. Alice's claim is admitted before the sale and is slow;
    // Bob's is admitted after it, and reads the record before hers is written.
    const aliceAt = gate();
    const aliceGo = gate();
    const bobAt = gate();
    const bobGo = gate();
    const put1 = one.stores.passes.put;
    one.stores.passes.put = async (r) => {
      if (r.lastIssuedTo !== null) {
        aliceAt.open();
        await aliceGo.opened;
      }
      await put1(r);
    };
    const put2 = two.stores.passes.put;
    two.stores.passes.put = async (r) => {
      if (r.lastIssuedTo !== null) {
        bobAt.open();
        await bobGo.opened;
      }
      await put2(r);
    };
    const alices = one.claim(seller.address, seller.by(alice!));
    await aliceAt.opened;
    await send(chain, alice!, seller.address, seller.abi, "execute", [w.collection.address, 0n, encodeFunctionData({ abi: w.collection.abi, functionName: "transferFrom", args: [seller.address, buyer.address, 1n] })]);
    const bobs = two.claim(buyer.address, buyer.by(bob!));
    await bobAt.opened;
    aliceGo.open();
    const a = await alices;
    bobGo.open();
    const b = await bobs;
    expect((await w.record()).lastIssuedTo).toBe(buyer.address);
    const worksForSeller = a.status === 200 ? await one.get(a.download!) : 0;
    expect(a.status === 200 && b.status === 200 && a.download === b.download && worksForSeller === 200).toBe(false);
  }, 60_000);

  it("D8: a token bound account owned by a Safe, claimed with an on-chain approval: the sale must end the links, since the account itself refuses the proof", async () => {
    const [alice, bob] = await actors(2);
    const safe = await newSafe([alice!]);
    const bound = await newBound(alice!);
    await bound.sell(alice!, safe.address);
    // The ERC-6551 reference account passes a signature on to an owner that
    // is a contract (OpenZeppelin SignatureChecker); the mock here only
    // recovers keys. So the account is asked through its owner.
    const real = publicClientSignatureVerifier(chain.publicClient, { counterfactual: false });
    const verifier: SignatureVerifier = {
      verify: async (i) => {
        const at = i.blockNumber === undefined ? {} : { blockNumber: i.blockNumber };
        const owner = (await chain.publicClient.readContract({ address: bound.parent.address, abi: bound.parent.abi, functionName: "ownerOf", args: [1n], ...at })) as Address;
        return real.verify({ ...i, address: owner });
      },
    };
    const w = await shared("erc721", bound.address, { ...READ });
    const now = w.instance({ verifier });
    let proof: { message: string; signature: Hex } | undefined;
    const sign = safe.approved();
    const a = await now.claim(bound.address, async (message) => {
      const signature = await sign(message);
      proof = { message, signature };
      return signature;
    });
    expect(a.status).toBe(200);
    expect(await verifier.verify({ address: bound.address, ...proof! })).toBe(true);
    const self = createWalletClient({ account: safe.address, chain: chain.publicClient.chain!, transport: http(chain.rpcUrl) });
    await chain.publicClient.waitForTransactionReceipt({ hash: await self.writeContract({ address: bound.parent.address, abi: bound.parent.abi, functionName: "transferFrom", args: [safe.address, bob!.address, 1n] }) });
    expect(await verifier.verify({ address: bound.address, ...proof! })).toBe(false); // The account says so when asked.
    expect(await now.get(a.download!)).toBe(409);
  }, 60_000);
});

async function delegateOwner(b: Awaited<ReturnType<typeof newBound>>) {
  return getAddress((await chain.publicClient.readContract({ address: b.parent.address, abi: b.parent.abi, functionName: "ownerOf", args: [1n] })) as Address);
}

describe("the previous controller's tap against the new controller's claim", () => {
  it.each(["owners", "erc6551"] as const)("D10 (%s): the old link is tapped while the buyer claims: the buyer's new pass must survive", async (how) => {
    for (const standard of ["erc721", "erc1155"] as const) {
      const [alice, bob] = await actors(2);
      const account = await newBound(alice!);
      const w = await shared(standard, account.address, how === "owners" ? READ : { contractAccounts: { readController: erc6551Controller(chain.publicClient) } });
      const one = w.instance();
      const two = w.instance();
      const old = await one.claim(account.address, account.by(alice!));
      await account.sell(alice!, bob!.address);
      // The tap found the change and is about to write the retired record.
      let bobs: Served | undefined;
      const put = one.stores.passes.put;
      one.stores.passes.put = async (r) => {
        if (!bobs) bobs = await two.claim(account.address, account.by(bob!));
        await put(r);
      };
      expect(await one.get(old.download!)).toBe(409);
      expect(bobs!.status).toBe(200);
      expect(await two.get(bobs!.download!), standard).toBe(200);
    }
  }, 60_000);
});

/// The same harness with the disputed step left out. These must PASS: they
///  show that a red test above is the step it names and not the harness.
describe("CONTROLS (must pass)", () => {
  it.each(["erc721", "erc1155"] as const)("C1 (%s): the seller on a lagging node after the buyer's claim, and then the buyer's tap: 503, and the buyer keeps the pass", async (standard) => {
    const [alice, bob] = await actors(2);
    const account = await newBound(alice!);
    const w = await shared(standard, account.address, READ);
    const now = w.instance();
    const late = w.instance();
    const first = await now.claim(account.address, account.by(alice!));
    late.node.behind = await head();
    await account.sell(alice!, bob!.address);
    expect(await now.get(first.download!)).toBe(409);
    const bobs = await now.claim(account.address, account.by(bob!));
    expect((await late.claim(account.address, account.by(alice!))).status).toBe(503);
    expect(await late.get(bobs.download!)).toBe(503);
    expect(await now.get(bobs.download!)).toBe(200);
    expect(await now.claim(account.address, account.by(bob!))).toEqual(bobs);
  }, 60_000);

  it("C2: as D1, but the buyer taps after the seller's claim has been refused: 200", async () => {
    const [alice, bob] = await actors(2);
    const account = await newBound(alice!);
    const w = await shared("erc721", account.address, READ);
    const now = w.instance();
    const late = w.instance();
    const first = await now.claim(account.address, account.by(alice!));
    late.node.behind = await head();
    await account.sell(alice!, bob!.address);
    expect(await now.get(first.download!)).toBe(409);
    await w.asBefore090();
    let bobs: Served | undefined;
    const keep = late.stores.passes.claimed;
    late.stores.passes.claimed = async (record) => {
      bobs = await now.claim(account.address, account.by(bob!));
      await keep(record);
    };
    expect((await late.claim(account.address, account.by(alice!))).status).toBe(503);
    expect(await now.get(bobs!.download!)).toBe(200);
  }, 60_000);

  it("C5: as D7, one claim after the other: the buyer gets other links and the seller's end", async () => {
    const [alice, bob] = await actors(2);
    const seller = await newBound(alice!);
    const buyer = await newBound(bob!);
    const w = await shared("erc721", seller.address, READ);
    const now = w.instance();
    const a = await now.claim(seller.address, seller.by(alice!));
    await send(chain, alice!, seller.address, seller.abi, "execute", [w.collection.address, 0n, encodeFunctionData({ abi: w.collection.abi, functionName: "transferFrom", args: [seller.address, buyer.address, 1n] })]);
    const b = await now.claim(buyer.address, buyer.by(bob!));
    expect(b.status).toBe(200);
    expect(b.download).not.toBe(a.download);
    expect(await now.get(a.download!)).toBe(404);
    expect(await now.get(b.download!)).toBe(200);
  }, 60_000);
});

describe("more of the same", () => {
  it("D1b: while the seller's claim is being refused, the buyer's second phone must not reset the first", async () => {
    const [alice, bob] = await actors(2);
    const account = await newBound(alice!);
    const w = await shared("erc721", account.address, READ);
    const now = w.instance();
    const late = w.instance();
    const first = await now.claim(account.address, account.by(alice!));
    late.node.behind = await head();
    await account.sell(alice!, bob!.address);
    expect(await now.get(first.download!)).toBe(409);
    await w.asBefore090();
    let phone1: Served | undefined;
    const written = gate();
    const keep = late.stores.passes.claimed;
    late.stores.passes.claimed = async (record) => {
      phone1 = await now.claim(account.address, account.by(bob!));
      await keep(record);
      written.open();
    };
    const alices = late.claim(account.address, account.by(alice!));
    await written.opened;
    const phone2 = await now.claim(account.address, account.by(bob!));
    expect((await alices).status).toBe(503);
    expect({ phone2: phone2.status, same: phone2.download === phone1!.download, phone1: await now.get(phone1!.download!) }).toEqual({ phone2: 200, same: true, phone1: 200 });
  }, 60_000);
});

// D5b of the first review replayed rows in flight, which are gone. The fuzz
// that found it is kept-proofs-fuzz.test.ts.

it("D2r: D2 with erc6551Controller (red on 0.7.0)", async () => {
  const [alice, bob] = await actors(2);
  const account = await newBound(alice!);
  const w = await shared("erc721", account.address, { contractAccounts: { readController: erc6551Controller(chain.publicClient) } });
  const now = w.instance();
  const readAt = erc6551Controller(chain.publicClient);
  let behind: bigint | null = null;
  const late = w.instance({ contractAccounts: { readController: (a, o) => readAt(a, { blockNumber: behind ?? o!.blockNumber! }) } });
  const first = await now.claim(account.address, account.by(alice!));
  behind = late.node.behind = await head();
  await account.sell(alice!, bob!.address);
  expect(await now.get(first.download!)).toBe(409);
  await w.asBefore090();
  let bobs: Served | undefined;
  const put = late.stores.passes.put;
  late.stores.passes.put = async (record) => {
    if (!bobs && record.lastIssuedTo !== null) bobs = await now.claim(account.address, account.by(bob!));
    await put(record);
  };
  const alices = await late.claim(account.address, account.by(alice!));
  expect(bobs!.status).toBe(200);
  expect({ seller: alices.status, sameLinks: alices.download === bobs!.download, buyersPass: await now.get(bobs!.download!) }).toEqual({ seller: 503, sameLinks: false, buyersPass: 200 });
}, 60_000);
